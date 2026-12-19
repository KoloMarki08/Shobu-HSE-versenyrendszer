using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;
using Versenyrendszer.Services;

namespace Versenyrendszer.Controllers
{
    [Route("api/[controller]")]
    [ApiController]
    [RequestSizeLimit(131_072)]
    public class WebAuthnController : ControllerBase
    {
        private const int MaxCredentialsPerUser = 10;

        private readonly AppDbContext _context;
        private readonly AuthService _auth;
        private readonly WebAuthnService _webAuthn;
        private readonly IWebHostEnvironment _env;

        public sealed class RegisterOptionsDto
        {
            public string? CurrentPassword { get; set; }
        }

        public sealed class RegisterVerifyDto
        {
            public string? ChallengeId { get; set; }
            public string? DeviceName { get; set; }
            public string? ClientDataJson { get; set; }
            public string? AttestationObject { get; set; }
            public List<string>? Transports { get; set; }
        }

        public sealed class AssertionVerifyDto
        {
            public string? ChallengeId { get; set; }
            public string? CredentialId { get; set; }
            public string? ClientDataJson { get; set; }
            public string? AuthenticatorData { get; set; }
            public string? Signature { get; set; }
            public string? Honeypot { get; set; }
        }

        public sealed class RecoveryVerifyDto
        {
            public string? MfaToken { get; set; }
            public string? RecoveryCode { get; set; }
            public string? Honeypot { get; set; }
        }

        public sealed class PasskeyOptionsDto
        {
            public string? Username { get; set; }
            public string? Honeypot { get; set; }
        }

        public sealed class PasswordConfirmDto
        {
            public string? CurrentPassword { get; set; }
            public bool? Enabled { get; set; }
        }

        public sealed class TotpCodeDto
        {
            public string? Code { get; set; }
            public string? MfaToken { get; set; }
            public string? Honeypot { get; set; }
        }

        public WebAuthnController(
            AppDbContext context,
            AuthService auth,
            WebAuthnService webAuthn,
            IWebHostEnvironment env)
        {
            _context = context;
            _auth = auth;
            _webAuthn = webAuthn;
            _env = env;
        }

        // =====================================================================
        // 1. ÖNKISZOLGÁLÓ BIOMETRIKUS BEÁLLÍTÁSOK (CSAK ADMIN ÉS COACH)
        // =====================================================================

        [HttpGet("status")]
        public async Task<IActionResult> GetStatus()
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });

            bool eligible = WebAuthnService.IsBiometricEligibleRole(user.Role);
            var creds = await _context.WebAuthnCredentials
                .AsNoTracking()
                .Where(c => c.UserId == user.Id)
                .OrderByDescending(c => c.Id)
                .Select(c => new
                {
                    id = c.Id,
                    deviceName = string.IsNullOrWhiteSpace(c.DeviceName) ? "Biometrikus eszköz" : c.DeviceName,
                    createdAt = c.CreatedAt,
                    lastUsedAt = c.LastUsedAt
                })
                .ToListAsync();

            bool totpEnabled = WebAuthnService.HasTotpConfigured(user);
            return Ok(new
            {
                supportedRole = eligible,
                role = AuthService.NormalizeRole(user.Role),
                twoFactorEnabled = user.TwoFactorEnabled && (creds.Count > 0 || totpEnabled),
                totpEnabled,
                credentials = creds,
                remainingRecoveryCodes = WebAuthnService.CountRecoveryCodes(user)
            });
        }

        [HttpPost("register/options")]
        public async Task<IActionResult> GetRegisterOptions([FromBody] RegisterOptionsDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });

            if (!WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new
                {
                    error = "Bírói / pástkezelői (JUDGE) fiókoknál a közös gépes váltás miatt a biometrikus kétlépcsős azonosítás nem engedélyezett."
                });
            }

            if (string.IsNullOrEmpty(dto?.CurrentPassword) ||
                !AuthService.VerifyPassword(dto.CurrentPassword, user.Password, out _))
            {
                return Unauthorized(new { error = "A biometrikus eszköz párosításához add meg a jelenlegi jelszavadat!" });
            }

            var existingCreds = await _context.WebAuthnCredentials
                .AsNoTracking()
                .Where(c => c.UserId == user.Id)
                .ToListAsync();

            if (existingCreds.Count >= MaxCredentialsPerUser)
            {
                return BadRequest(new { error = $"Legfeljebb {MaxCredentialsPerUser} biometrikus eszköz párosítható egy fiókhoz." });
            }

            var options = _webAuthn.CreateRegistrationOptions(
                HttpContext,
                _env.IsDevelopment(),
                user,
                existingCreds,
                out string challengeId);

            return Ok(new
            {
                challengeId,
                publicKey = options
            });
        }

        [HttpPost("register/verify")]
        public async Task<IActionResult> VerifyRegister([FromBody] RegisterVerifyDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });
            if (dto == null || string.IsNullOrWhiteSpace(dto.ChallengeId))
            {
                return BadRequest(new { error = "Hiányzó WebAuthn párosítási adatok." });
            }

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });
            if (!WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Ez a rang nem párosíthat biometrikus eszközt." });
            }

            int currentCount = await _context.WebAuthnCredentials.CountAsync(c => c.UserId == user.Id);
            if (currentCount >= MaxCredentialsPerUser)
            {
                return BadRequest(new { error = $"Legfeljebb {MaxCredentialsPerUser} eszköz párosítható." });
            }

            var res = _webAuthn.VerifyRegistration(
                HttpContext,
                _env.IsDevelopment(),
                dto.ChallengeId,
                user.Id,
                dto.ClientDataJson,
                dto.AttestationObject);

            if (!res.Success)
            {
                return BadRequest(new { error = res.Error });
            }

            bool duplicateCred = await _context.WebAuthnCredentials
                .AsNoTracking()
                .AnyAsync(c => c.CredentialId == res.CredentialId);
            if (duplicateCred)
            {
                return Conflict(new { error = "Ez a biometrikus kulcs már párosítva van!" });
            }

            var cleanName = Truncate((dto.DeviceName ?? string.Empty).Trim(), 120);
            if (string.IsNullOrWhiteSpace(cleanName)) cleanName = "Face ID / Ujjlenyomat";

            var cleanTransports = dto.Transports != null && dto.Transports.Count > 0
                ? Truncate(string.Join(",", dto.Transports.Take(6).Select(t => (t ?? string.Empty).Trim()).Where(t => t.Length > 0)), 120)
                : "internal,hybrid";

            var nowStr = DateTime.UtcNow.ToString("yyyy-MM-dd HH:mm");
            var entity = new WebAuthnCredential
            {
                UserId = user.Id,
                CredentialId = res.CredentialId,
                PublicKeySpki = res.PublicKeySpki,
                Algorithm = res.Algorithm,
                SignCount = res.SignCount,
                DeviceName = cleanName,
                Transports = cleanTransports,
                CreatedAt = nowStr,
                LastUsedAt = nowStr
            };

            _context.WebAuthnCredentials.Add(entity);
            user.TwoFactorEnabled = true;

            List<string>? newRecoveryCodes = null;
            if (WebAuthnService.CountRecoveryCodes(user) == 0)
            {
                newRecoveryCodes = WebAuthnService.GenerateRecoveryCodes(user);
            }

            await _context.SaveChangesAsync();

            return Ok(new
            {
                saved = true,
                credential = new
                {
                    id = entity.Id,
                    deviceName = entity.DeviceName,
                    createdAt = entity.CreatedAt,
                    lastUsedAt = entity.LastUsedAt
                },
                twoFactorEnabled = user.TwoFactorEnabled,
                recoveryCodes = newRecoveryCodes,
                remainingRecoveryCodes = WebAuthnService.CountRecoveryCodes(user)
            });
        }

        [HttpPost("toggle-2fa")]
        public async Task<IActionResult> ToggleTwoFactor([FromBody] PasswordConfirmDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });
            if (!WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Nem jogosult rang." });
            }

            if (string.IsNullOrEmpty(dto?.CurrentPassword) ||
                !AuthService.VerifyPassword(dto.CurrentPassword, user.Password, out _))
            {
                return Unauthorized(new { error = "Hibás jelszó!" });
            }

            bool wantEnable = dto.Enabled ?? false;
            if (wantEnable)
            {
                bool hasCred = await _context.WebAuthnCredentials.AsNoTracking().AnyAsync(c => c.UserId == user.Id);
                bool hasTotp = WebAuthnService.HasTotpConfigured(user);
                if (!hasCred && !hasTotp)
                {
                    return BadRequest(new { error = "Előbb állíts be legalább egy biometrikus eszközt vagy 6 jegyű hitelesítő alkalmazást!" });
                }
            }

            user.TwoFactorEnabled = wantEnable;
            await _context.SaveChangesAsync();

            return Ok(new
            {
                twoFactorEnabled = user.TwoFactorEnabled
            });
        }

        [HttpPost("recovery-codes/regenerate")]
        public async Task<IActionResult> RegenerateRecoveryCodes([FromBody] PasswordConfirmDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });
            if (!WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Nem jogosult rang." });
            }

            if (string.IsNullOrEmpty(dto?.CurrentPassword) ||
                !AuthService.VerifyPassword(dto.CurrentPassword, user.Password, out _))
            {
                return Unauthorized(new { error = "Az új vészhelyzeti kódok generálásához add meg a jelenlegi jelszavadat!" });
            }

            bool hasCred = await _context.WebAuthnCredentials.AsNoTracking().AnyAsync(c => c.UserId == user.Id);
            bool hasTotp = WebAuthnService.HasTotpConfigured(user);
            if (!hasCred && !hasTotp)
            {
                return BadRequest(new { error = "Előbb állíts be legalább egy kétlépcsős eszközt vagy hitelesítő alkalmazást!" });
            }

            var codes = WebAuthnService.GenerateRecoveryCodes(user);
            await _context.SaveChangesAsync();

            return Ok(new
            {
                recoveryCodes = codes,
                remainingRecoveryCodes = codes.Count
            });
        }

        [HttpPost("credentials/{id}/delete")]
        public async Task<IActionResult> DeleteCredential(int id, [FromBody] PasswordConfirmDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });

            if (string.IsNullOrEmpty(dto?.CurrentPassword) ||
                !AuthService.VerifyPassword(dto.CurrentPassword, user.Password, out _))
            {
                return Unauthorized(new { error = "A párosított eszköz törléséhez add meg a jelenlegi jelszavadat!" });
            }

            var cred = await _context.WebAuthnCredentials.FirstOrDefaultAsync(c => c.Id == id && c.UserId == user.Id);
            if (cred == null) return NotFound(new { error = "A megadott biometrikus eszköz nem található." });

            _context.WebAuthnCredentials.Remove(cred);
            await _context.SaveChangesAsync();

            bool stillHasCred = await _context.WebAuthnCredentials.AsNoTracking().AnyAsync(c => c.UserId == user.Id);
            bool stillHasTotp = WebAuthnService.HasTotpConfigured(user);
            if (!stillHasCred && !stillHasTotp)
            {
                user.TwoFactorEnabled = false;
                user.RecoveryCodesJson = string.Empty;
                await _context.SaveChangesAsync();
            }

            return Ok(new
            {
                deleted = true,
                twoFactorEnabled = user.TwoFactorEnabled
            });
        }

        // =====================================================================
        // 1/B. GÉPI ÉS HITELESÍTŐ ALKALMAZÁS (6 JEGYŰ TOTP) BEÁLLÍTÁSA
        // =====================================================================

        [HttpPost("totp/setup")]
        public async Task<IActionResult> SetupTotp([FromBody] PasswordConfirmDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });
            if (!WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Bírói (tatami) fiókokhoz a 2FA nem engedélyezett." });
            }

            if (string.IsNullOrEmpty(dto?.CurrentPassword) ||
                !AuthService.VerifyPassword(dto.CurrentPassword, user.Password, out _))
            {
                return Unauthorized(new { error = "A hitelesítő kód beállításához add meg a jelenlegi jelszavadat!" });
            }

            var (secret, otpauthUri) = _webAuthn.BeginTotpSetup(user);
            return Ok(new
            {
                secret,
                otpauthUri
            });
        }

        [HttpPost("totp/verify-setup")]
        public async Task<IActionResult> VerifyTotpSetup([FromBody] TotpCodeDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });
            if (!WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Nem jogosult rang." });
            }

            if (!_webAuthn.ConfirmTotpSetup(user, dto?.Code, out var err))
            {
                return BadRequest(new { error = err });
            }

            List<string>? newRecoveryCodes = null;
            if (WebAuthnService.CountRecoveryCodes(user) == 0)
            {
                newRecoveryCodes = WebAuthnService.GenerateRecoveryCodes(user);
            }

            await _context.SaveChangesAsync();

            return Ok(new
            {
                totpEnabled = true,
                twoFactorEnabled = user.TwoFactorEnabled,
                recoveryCodes = newRecoveryCodes,
                remainingRecoveryCodes = WebAuthnService.CountRecoveryCodes(user)
            });
        }

        [HttpPost("totp/disable")]
        public async Task<IActionResult> DisableTotp([FromBody] PasswordConfirmDto? dto)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid) return Unauthorized(new { error = "Hitelesítés szükséges!" });

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == caller.UserId);
            if (user == null) return Unauthorized(new { error = "A felhasználó nem található!" });

            if (string.IsNullOrEmpty(dto?.CurrentPassword) ||
                !AuthService.VerifyPassword(dto.CurrentPassword, user.Password, out _))
            {
                return Unauthorized(new { error = "A kikapcsoláshoz add meg a jelenlegi jelszavadat!" });
            }

            user.TotpSecret = string.Empty;
            bool stillHasCred = await _context.WebAuthnCredentials.AsNoTracking().AnyAsync(c => c.UserId == user.Id);
            if (!stillHasCred)
            {
                user.TwoFactorEnabled = false;
                user.RecoveryCodesJson = string.Empty;
            }
            await _context.SaveChangesAsync();

            return Ok(new
            {
                totpEnabled = false,
                twoFactorEnabled = user.TwoFactorEnabled
            });
        }

        // =====================================================================
        // 2. NYILVÁNOS BELÉPÉSI VÉGPONTOK (2. LÉPÉS ÉS 1-KATTINTÁSOS PASSKEY)
        // =====================================================================

        [HttpPost("login/verify-2fa")]
        public async Task<IActionResult> VerifyTwoFactorLogin([FromBody] AssertionVerifyDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.ChallengeId) || string.IsNullOrWhiteSpace(dto.CredentialId))
            {
                return BadRequest(new { error = "Hiányzó kétlépcsős biometrikus adatok." });
            }
            if (!string.IsNullOrWhiteSpace(dto.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            var ip = AuthService.GetClientIp(HttpContext);
            if (_auth.IsLockedOut(ip, null, out int waitSec))
            {
                return StatusCode(StatusCodes.Status429TooManyRequests, new
                {
                    error = $"Túl sok sikertelen belépési kísérlet! Kérlek várj {waitSec} másodpercet."
                });
            }

            var cred = await _context.WebAuthnCredentials.FirstOrDefaultAsync(c => c.CredentialId == dto.CredentialId.Trim());
            if (cred == null)
            {
                _auth.RecordFailure(ip);
                return Unauthorized(new { error = "Ismeretlen vagy visszavont biometrikus kulcs!" });
            }

            var result = _webAuthn.VerifyAssertion(
                HttpContext,
                _env.IsDevelopment(),
                dto.ChallengeId,
                "login-2fa",
                cred,
                dto.ClientDataJson,
                dto.AuthenticatorData,
                dto.Signature,
                out _);

            if (!result.Success)
            {
                _auth.RecordFailure(ip);
                return Unauthorized(new { error = result.Error });
            }

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == cred.UserId);
            if (user == null)
            {
                return Unauthorized(new { error = "A felhasználói fiók nem található." });
            }

            var blocked = CheckApprovalBlock(user);
            if (blocked != null) return blocked;

            _auth.ResetFailures(ip, user.Username);
            cred.SignCount = result.NewSignCount;
            cred.LastUsedAt = DateTime.UtcNow.ToString("yyyy-MM-dd HH:mm");
            await _context.SaveChangesAsync();

            return await BuildAuthenticatedResponseAsync(user);
        }

        [HttpPost("login/verify-totp")]
        public async Task<IActionResult> VerifyTotpLogin([FromBody] TotpCodeDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.MfaToken) || string.IsNullOrWhiteSpace(dto.Code))
            {
                return BadRequest(new { error = "Add meg a 6 jegyű hitelesítő kódot!" });
            }
            if (!string.IsNullOrWhiteSpace(dto.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            var ip = AuthService.GetClientIp(HttpContext);
            if (_auth.IsLockedOut(ip, null, out int waitSec))
            {
                return StatusCode(StatusCodes.Status429TooManyRequests, new
                {
                    error = $"Túl sok sikertelen kísérlet! Kérlek várj {waitSec} másodpercet."
                });
            }

            if (!_webAuthn.PeekChallengeUserId(dto.MfaToken, "login-2fa", out int userId) || userId <= 0)
            {
                return Unauthorized(new { error = "A belépési munkamenet lejárt. Kezdd elölről a jelszavas belépést!" });
            }

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == userId);
            if (user == null)
            {
                return Unauthorized(new { error = "A felhasználó nem található!" });
            }

            var blocked = CheckApprovalBlock(user);
            if (blocked != null) return blocked;

            if (!_webAuthn.VerifyUserTotp(user, dto.Code))
            {
                _auth.RecordFailure(ip, user.Username);
                return Unauthorized(new { error = "Hibás vagy lejárt 6 jegyű hitelesítő kód!" });
            }

            _webAuthn.ConsumeChallenge(dto.MfaToken, "login-2fa");
            _auth.ResetFailures(ip, user.Username);
            return await BuildAuthenticatedResponseAsync(user);
        }

        [HttpPost("login/verify-recovery")]
        public async Task<IActionResult> VerifyRecoveryCode([FromBody] RecoveryVerifyDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.MfaToken) || string.IsNullOrWhiteSpace(dto.RecoveryCode))
            {
                return BadRequest(new { error = "Add meg a helyreállító kódot!" });
            }
            if (!string.IsNullOrWhiteSpace(dto.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            var ip = AuthService.GetClientIp(HttpContext);
            if (_auth.IsLockedOut(ip, null, out int waitSec))
            {
                return StatusCode(StatusCodes.Status429TooManyRequests, new
                {
                    error = $"Túl sok sikertelen kísérlet! Kérlek várj {waitSec} másodpercet."
                });
            }

            if (!_webAuthn.PeekChallengeUserId(dto.MfaToken, "login-2fa", out int userId) || userId <= 0)
            {
                return Unauthorized(new { error = "A belépési munkamenet lejárt. Kezdd elölről a jelszavas belépést!" });
            }

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == userId);
            if (user == null)
            {
                return Unauthorized(new { error = "A felhasználó nem található!" });
            }

            var blocked = CheckApprovalBlock(user);
            if (blocked != null) return blocked;

            if (!WebAuthnService.ConsumeRecoveryCode(user, dto.RecoveryCode, out int remaining))
            {
                _auth.RecordFailure(ip, user.Username);
                return Unauthorized(new { error = "Hibás vagy már felhasznált helyreállító kód!" });
            }

            _webAuthn.ConsumeChallenge(dto.MfaToken, "login-2fa");
            _auth.ResetFailures(ip, user.Username);
            await _context.SaveChangesAsync();

            return await BuildAuthenticatedResponseAsync(user, remaining);
        }

        [HttpPost("passkey/options")]
        public async Task<IActionResult> GetPasskeyLoginOptions([FromBody] PasskeyOptionsDto? dto)
        {
            if (dto != null && !string.IsNullOrWhiteSpace(dto.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            User? user = null;
            var creds = new List<WebAuthnCredential>();
            if (!string.IsNullOrWhiteSpace(dto?.Username))
            {
                var unameLower = dto.Username.Trim().ToLower();
                user = await _context.Users.AsNoTracking().FirstOrDefaultAsync(u =>
                    u.Username.ToLower() == unameLower ||
                    (u.Email != string.Empty && u.Email.ToLower() == unameLower));

                if (user != null && WebAuthnService.IsBiometricEligibleRole(user.Role))
                {
                    creds = await _context.WebAuthnCredentials
                        .AsNoTracking()
                        .Where(c => c.UserId == user.Id)
                        .ToListAsync();
                }

                // Ne szivárogtassunk felhasználó-létezést vagy hiányzó passkey-t: ha nincs konkrét találat, üres allowCredentials-zel adunk vissza kihívást
            }

            var options = _webAuthn.CreatePasskeyLoginOptions(
                HttpContext,
                _env.IsDevelopment(),
                user,
                creds,
                out string challengeId);

            return Ok(new
            {
                challengeId,
                publicKey = options
            });
        }

        [HttpPost("passkey/verify")]
        public async Task<IActionResult> VerifyPasskeyLogin([FromBody] AssertionVerifyDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.ChallengeId) || string.IsNullOrWhiteSpace(dto.CredentialId))
            {
                return BadRequest(new { error = "Hiányzó Passkey hitelesítési adatok." });
            }
            if (!string.IsNullOrWhiteSpace(dto.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            var ip = AuthService.GetClientIp(HttpContext);
            if (_auth.IsLockedOut(ip, null, out int waitSec))
            {
                return StatusCode(StatusCodes.Status429TooManyRequests, new
                {
                    error = $"Túl sok sikertelen kísérlet! Kérlek várj {waitSec} másodpercet."
                });
            }

            var cred = await _context.WebAuthnCredentials.FirstOrDefaultAsync(c => c.CredentialId == dto.CredentialId.Trim());
            if (cred == null)
            {
                _auth.RecordFailure(ip);
                return Unauthorized(new { error = "Ehhez az eszközhöz nincs párosított fiók ezen a szerveren." });
            }

            var result = _webAuthn.VerifyAssertion(
                HttpContext,
                _env.IsDevelopment(),
                dto.ChallengeId,
                "passkey-login",
                cred,
                dto.ClientDataJson,
                dto.AuthenticatorData,
                dto.Signature,
                out _);

            if (!result.Success)
            {
                _auth.RecordFailure(ip);
                return Unauthorized(new { error = result.Error });
            }

            var user = await _context.Users.FirstOrDefaultAsync(u => u.Id == cred.UserId);
            if (user == null || !WebAuthnService.IsBiometricEligibleRole(user.Role))
            {
                return Unauthorized(new { error = "A fiók nem érhető el biometrikus belépéssel." });
            }

            var blocked = CheckApprovalBlock(user);
            if (blocked != null) return blocked;

            _auth.ResetFailures(ip, user.Username);
            cred.SignCount = result.NewSignCount;
            cred.LastUsedAt = DateTime.UtcNow.ToString("yyyy-MM-dd HH:mm");
            await _context.SaveChangesAsync();

            return await BuildAuthenticatedResponseAsync(user);
        }

        // =====================================================================
        // 3. ADMIN VÉSZHELYZETI 2FA VISSZAÁLLÍTÁS
        // =====================================================================

        [HttpPost("admin/reset-user/{userId}")]
        public async Task<IActionResult> AdminResetUserTwoFactor(int userId)
        {
            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            if (!caller.Valid || caller.Role != "ADMIN")
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak adminisztrátor végezheti el ezt a műveletet." });
            }

            var target = await _context.Users.FirstOrDefaultAsync(u => u.Id == userId);
            if (target == null) return NotFound(new { error = "A felhasználó nem található!" });

            if (AuthService.IsSuperAdmin(target.Username) && !AuthService.IsSuperAdmin(caller.Username))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new
                {
                    error = "A főrendszergazda (KoloMarki) kétlépcsős védelme más adminisztrátor által nem törölhető!"
                });
            }

            var creds = await _context.WebAuthnCredentials.Where(c => c.UserId == target.Id).ToListAsync();
            if (creds.Count > 0)
            {
                _context.WebAuthnCredentials.RemoveRange(creds);
            }
            target.TwoFactorEnabled = false;
            target.RecoveryCodesJson = string.Empty;
            target.TotpSecret = string.Empty;
            await _context.SaveChangesAsync();

            return Ok(new
            {
                reset = true,
                userId = target.Id,
                username = target.Username
            });
        }

        private IActionResult? CheckApprovalBlock(User user)
        {
            var normalizedRole = AuthService.NormalizeRole(user.Role);
            var approvalStatus = AuthService.NormalizeApprovalStatus(user.ApprovalStatus);
            if (normalizedRole == "COACH" && approvalStatus == "PENDING")
            {
                return StatusCode(StatusCodes.Status403Forbidden, new
                {
                    error = "A regisztrációd jelenleg még szervezői elbírálás alatt áll!",
                    approvalStatus = "PENDING"
                });
            }
            if (normalizedRole == "COACH" && approvalStatus == "REJECTED")
            {
                return StatusCode(StatusCodes.Status403Forbidden, new
                {
                    error = "A regisztrációdat a szervezőség elutasította.",
                    approvalStatus = "REJECTED"
                });
            }
            return null;
        }

        private async Task<IActionResult> BuildAuthenticatedResponseAsync(User user, int? remainingRecoveryCodes = null)
        {
            var normalizedRole = AuthService.NormalizeRole(user.Role);
            var approvalStatus = AuthService.NormalizeApprovalStatus(user.ApprovalStatus);
            var token = _auth.CreateToken(user);
            var displayName = string.IsNullOrWhiteSpace(user.FullName) ? user.Username : user.FullName;
            int passkeyCount = await _context.WebAuthnCredentials.AsNoTracking().CountAsync(c => c.UserId == user.Id);
            bool totpEnabled = WebAuthnService.HasTotpConfigured(user);

            return Ok(new
            {
                id = user.Id,
                username = user.Username,
                displayName,
                fullName = user.FullName ?? string.Empty,
                email = string.IsNullOrWhiteSpace(user.Email) ? user.Username : user.Email,
                club = user.Club ?? string.Empty,
                degree = user.Degree ?? string.Empty,
                role = normalizedRole,
                approvalStatus,
                twoFactorEnabled = user.TwoFactorEnabled && (passkeyCount > 0 || totpEnabled),
                totpEnabled,
                passkeyCount,
                remainingRecoveryCodes,
                token
            });
        }

        private static string Truncate(string value, int maxLen) =>
            value.Length <= maxLen ? value : value.Substring(0, maxLen);
    }
}
