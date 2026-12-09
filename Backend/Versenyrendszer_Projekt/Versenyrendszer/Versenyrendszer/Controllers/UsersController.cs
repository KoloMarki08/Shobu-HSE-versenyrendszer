using System.Net.Http.Json;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;
using Versenyrendszer.Services;

namespace Versenyrendszer.Controllers
{
    [Route("api/[controller]")]
    [ApiController]
    [RequestSizeLimit(262_144)]
    public class UsersController : ControllerBase
    {
        private static readonly HttpClient SharedHttpClient = new() { Timeout = TimeSpan.FromSeconds(5) };

        private readonly AppDbContext _context;
        private readonly AuthService _auth;
        private readonly EmailService _emailService;
        private readonly WebAuthnService _webAuthn;
        private readonly IWebHostEnvironment _env;

        public sealed class LoginDto
        {
            public string? Username { get; set; }
            public string? Password { get; set; }
            public string? CaptchaToken { get; set; }
            public string? Honeypot { get; set; }
        }

        public sealed class UserUpsertDto
        {
            public int Id { get; set; }
            public string? Username { get; set; }
            public string? Password { get; set; }
            public string? Role { get; set; }
            public string? ApprovalStatus { get; set; }
            public string? Email { get; set; }
            public string? FullName { get; set; }
            public string? Club { get; set; }
            public string? Branchief { get; set; }
            public string? Phone { get; set; }
            public string? Country { get; set; }
            public string? Degree { get; set; }
            public string? IkoMembership { get; set; }
            public string? RejectionReason { get; set; }
            public string? CaptchaToken { get; set; }
            public string? Honeypot { get; set; }
        }

        public sealed class RejectRegistrationDto
        {
            public string? Reason { get; set; }
        }

        public sealed class TestEmailDto
        {
            public string? ToEmail { get; set; }
        }

        public UsersController(
            AppDbContext context,
            AuthService auth,
            EmailService emailService,
            WebAuthnService webAuthn,
            IWebHostEnvironment env)
        {
            _context = context;
            _auth = auth;
            _emailService = emailService;
            _webAuthn = webAuthn;
            _env = env;
        }

        private static async Task<bool> VerifyExternalHCaptchaIfConfiguredAsync(string? captchaToken, string remoteIp)
        {
            var secret = Environment.GetEnvironmentVariable("TATAMI_HCAPTCHA_SECRET");
            if (string.IsNullOrWhiteSpace(secret))
            {
                return true;
            }
            if (string.IsNullOrWhiteSpace(captchaToken) || captchaToken.Length > 4096)
            {
                return false;
            }
            try
            {
                using var content = new FormUrlEncodedContent(new Dictionary<string, string>
                {
                    ["secret"] = secret,
                    ["response"] = captchaToken,
                    ["remoteip"] = remoteIp
                });
                using var resp = await SharedHttpClient.PostAsync("https://api.hcaptcha.com/siteverify", content);
                if (!resp.IsSuccessStatusCode) return false;
                var json = await resp.Content.ReadFromJsonAsync<Dictionary<string, object>>();
                return json != null && json.TryGetValue("success", out var s) && string.Equals(s?.ToString(), "True", StringComparison.OrdinalIgnoreCase);
            }
            catch
            {
                return false;
            }
        }

        [HttpGet]
        public async Task<ActionResult<IEnumerable<object>>> GetUsers()
        {
            var users = await _context.Users
                .AsNoTracking()
                .Select(u => new
                {
                    id = u.Id,
                    username = u.Username,
                    role = AuthService.NormalizeRole(u.Role),
                    approvalStatus = AuthService.NormalizeApprovalStatus(u.ApprovalStatus),
                    email = string.IsNullOrWhiteSpace(u.Email) ? u.Username : u.Email,
                    fullName = u.FullName ?? string.Empty,
                    club = u.Club ?? string.Empty,
                    branchief = u.Branchief ?? string.Empty,
                    phone = u.Phone ?? string.Empty,
                    country = u.Country ?? string.Empty,
                    degree = u.Degree ?? string.Empty,
                    ikoMembership = u.IkoMembership ?? string.Empty,
                    rejectionReason = u.RejectionReason ?? string.Empty,
                    registeredAt = u.RegisteredAt ?? string.Empty,
                    twoFactorEnabled = u.TwoFactorEnabled
                })
                .ToListAsync();

            return Ok(users);
        }

        [HttpPost("login")]
        public async Task<IActionResult> Login([FromBody] LoginDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.Username) || string.IsNullOrEmpty(dto.Password))
            {
                return BadRequest(new { error = "Add meg a felhasználónevet és a jelszót!" });
            }

            if (dto.Username.Length > 255 || dto.Password.Length > AuthService.MaxPasswordLength)
            {
                return BadRequest(new { error = "Érvénytelen bejelentkezési adathossz!" });
            }

            if (!string.IsNullOrWhiteSpace(dto.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            var uname = dto.Username.Trim();
            var ip = AuthService.GetClientIp(HttpContext);
            if (_auth.IsLockedOut(ip, uname, out int waitSec))
            {
                return StatusCode(StatusCodes.Status429TooManyRequests, new
                {
                    error = $"Túl sok sikertelen belépési kísérlet! Kérlek várj {waitSec} másodpercet."
                });
            }

            if (!await VerifyExternalHCaptchaIfConfiguredAsync(dto.CaptchaToken, ip))
            {
                _auth.RecordFailure(ip, uname);
                return BadRequest(new { error = "Érvénytelen CAPTCHA ellenőrzés!" });
            }

            var unameLower = uname.ToLower();
            var user = await _context.Users.FirstOrDefaultAsync(u =>
                u.Username.ToLower() == unameLower ||
                (u.Email != string.Empty && u.Email.ToLower() == unameLower));

            if (user == null || !AuthService.VerifyPassword(dto.Password, user.Password, out bool needsRehash))
            {
                _auth.RecordFailure(ip, uname);
                return Unauthorized(new { error = "Hibás felhasználónév vagy jelszó!" });
            }

            _auth.ResetFailures(ip, uname);
            var normalizedRole = AuthService.NormalizeRole(user.Role);
            var approvalStatus = AuthService.NormalizeApprovalStatus(user.ApprovalStatus);

            if (needsRehash ||
                !string.Equals(user.Role, normalizedRole, StringComparison.Ordinal) ||
                !string.Equals(user.ApprovalStatus, approvalStatus, StringComparison.Ordinal))
            {
                if (needsRehash)
                {
                    user.Password = AuthService.HashPassword(dto.Password);
                }
                user.Role = normalizedRole;
                user.ApprovalStatus = approvalStatus;
                await _context.SaveChangesAsync();
            }

            if (normalizedRole == "COACH" && approvalStatus == "PENDING")
            {
                return StatusCode(StatusCodes.Status403Forbidden, new
                {
                    error = "A regisztrációd jelenleg még szervezői elbírálás alatt áll! Amint jóváhagyásra kerül, e-mailben értesítünk, és utána tudsz bejelentkezni.",
                    approvalStatus = "PENDING"
                });
            }

            if (normalizedRole == "COACH" && approvalStatus == "REJECTED")
            {
                var defaultReason = _emailService.GetSettings(maskPassword: true).DefaultRejectionReason;
                var reason = string.IsNullOrWhiteSpace(user.RejectionReason) ? defaultReason : user.RejectionReason;
                return StatusCode(StatusCodes.Status403Forbidden, new
                {
                    error = $"A regisztrációdat a szervezőség elutasította. Indoklás: {reason}",
                    approvalStatus = "REJECTED",
                    rejectionReason = reason
                });
            }

            var displayName = string.IsNullOrWhiteSpace(user.FullName) ? user.Username : user.FullName;

            if (user.TwoFactorEnabled && WebAuthnService.IsBiometricEligibleRole(normalizedRole))
            {
                var creds = await _context.WebAuthnCredentials
                    .AsNoTracking()
                    .Where(c => c.UserId == user.Id)
                    .ToListAsync();
                bool hasTotp = WebAuthnService.HasTotpConfigured(user);

                if (creds.Count > 0 || hasTotp)
                {
                    object? mfaOptions = null;
                    string mfaToken;
                    if (creds.Count > 0)
                    {
                        mfaOptions = _webAuthn.CreateTwoFactorLoginOptions(
                            HttpContext,
                            _env.IsDevelopment(),
                            user,
                            creds,
                            out mfaToken);
                    }
                    else
                    {
                        mfaToken = _webAuthn.IssueMfaSessionOnly(HttpContext, _env.IsDevelopment(), user);
                    }

                    return Ok(new
                    {
                        requiresTwoFactor = true,
                        mfaToken,
                        username = user.Username,
                        displayName,
                        role = normalizedRole,
                        hasWebAuthn = creds.Count > 0,
                        hasTotp,
                        publicKey = mfaOptions,
                        hasRecoveryCodes = WebAuthnService.CountRecoveryCodes(user) > 0
                    });
                }
            }

            var token = _auth.CreateToken(user);
            int passkeyCount = await _context.WebAuthnCredentials.AsNoTracking().CountAsync(c => c.UserId == user.Id);
            bool hasTotpActive = WebAuthnService.HasTotpConfigured(user);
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
                twoFactorEnabled = user.TwoFactorEnabled && (passkeyCount > 0 || hasTotpActive),
                totpEnabled = hasTotpActive,
                passkeyCount,
                token
            });
        }

        [HttpPost]
        public async Task<IActionResult> PostUser([FromBody] UserUpsertDto? user)
        {
            return await RegisterOrCreateUserInternal(user);
        }

        [HttpPost("register")]
        public async Task<IActionResult> Register([FromBody] UserUpsertDto? user)
        {
            return await RegisterOrCreateUserInternal(user);
        }

        private async Task<IActionResult> RegisterOrCreateUserInternal(UserUpsertDto? user)
        {
            if (user == null || string.IsNullOrWhiteSpace(user.Username))
            {
                return BadRequest(new { error = "A felhasználónév / e-mail cím megadása kötelező!" });
            }

            if (!string.IsNullOrWhiteSpace(user.Honeypot))
            {
                return BadRequest(new { error = "Automatizált kérés észlelve." });
            }

            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            bool isAdminCaller = caller.Valid && caller.Role == "ADMIN";
            var ip = AuthService.GetClientIp(HttpContext);

            if (!isAdminCaller)
            {
                if (!_auth.TryAcquireRegistrationSlot(ip, out int retrySec))
                {
                    return StatusCode(StatusCodes.Status429TooManyRequests, new
                    {
                        error = $"Túl sok regisztrációs kérés érkezett erről az IP címről! Kérlek próbáld újra {retrySec} másodperc múlva."
                    });
                }

                if (!await VerifyExternalHCaptchaIfConfiguredAsync(user.CaptchaToken, ip))
                {
                    return BadRequest(new { error = "Érvénytelen CAPTCHA ellenőrzés!" });
                }

                if (string.IsNullOrEmpty(user.Password) ||
                    user.Password.Length < 8 ||
                    user.Password.Length > AuthService.MaxPasswordLength ||
                    !user.Password.Any(char.IsDigit) ||
                    !user.Password.Any(char.IsLetter) ||
                    !user.Password.Any(c => !char.IsLetterOrDigit(c) && !char.IsWhiteSpace(c)))
                {
                    return BadRequest(new
                    {
                        error = "A jelszónak 8 és 128 karakter között kell lennie, és tartalmaznia kell betűt, számot, valamint legalább 1 speciális karaktert!"
                    });
                }

                if (string.IsNullOrWhiteSpace(user.Club))
                {
                    return BadRequest(new { error = "A klub / egyesület nevének megadása kötelező!" });
                }
            }
            else if (string.IsNullOrEmpty(user.Password) || user.Password.Length < 4 || user.Password.Length > AuthService.MaxPasswordLength)
            {
                return BadRequest(new { error = "A jelszónak 4 és 128 karakter között kell lennie!" });
            }

            var cleanUsername = user.Username.Trim();
            var cleanEmail = string.IsNullOrWhiteSpace(user.Email) ? cleanUsername : user.Email.Trim();

            if (cleanUsername.Length > 255 || cleanEmail.Length > 255)
            {
                return BadRequest(new { error = "A felhasználónév vagy e-mail cím túl hosszú!" });
            }

            // A főrendszergazda név nem regisztrálható újra
            if (AuthService.IsSuperAdmin(cleanUsername) || AuthService.IsSuperAdmin(cleanEmail))
            {
                return Conflict(new { error = "Ezzel a felhasználónévvel vagy e-mail címmel már létezik fiók!" });
            }

            // Ha e-mail cím formátumú (vagy nem admin regisztrál), szigorú RFC / CRLF ellenőrzés
            if (!isAdminCaller && !EmailService.IsLikelyEmail(cleanEmail))
            {
                return BadRequest(new { error = "Adj meg egy érvényes e-mail címet!" });
            }
            if (!string.IsNullOrWhiteSpace(user.Email) && !EmailService.IsLikelyEmail(cleanEmail))
            {
                return BadRequest(new { error = "Az e-mail cím formátuma érvénytelen!" });
            }

            var uLower = cleanUsername.ToLower();
            var eLower = cleanEmail.ToLower();
            bool duplicateExists = await _context.Users
                .AsNoTracking()
                .AnyAsync(u =>
                    u.Username.ToLower() == uLower ||
                    u.Username.ToLower() == eLower ||
                    (u.Email != string.Empty && (u.Email.ToLower() == eLower || u.Email.ToLower() == uLower)));

            if (duplicateExists)
            {
                // Egységes hibaüzenet fiókállapot-kiszivárgás (PENDING enumeráció) nélkül
                return Conflict(new { error = "Ezzel a felhasználónévvel vagy e-mail címmel már szerepel fiók vagy kérelem a rendszerben!" });
            }

            var assignedRole = isAdminCaller
                ? AuthService.NormalizeRole(user.Role)
                : "COACH";

            var assignedStatus = isAdminCaller
                ? (string.IsNullOrWhiteSpace(user.ApprovalStatus) ? "APPROVED" : AuthService.NormalizeApprovalStatus(user.ApprovalStatus))
                : "PENDING";

            var cleanClub = (user.Club ?? string.Empty).Trim();
            if (assignedRole == "COACH" && string.IsNullOrWhiteSpace(cleanClub))
            {
                cleanClub = cleanUsername;
            }

            var entity = new User
            {
                Username = cleanUsername,
                Password = AuthService.HashPassword(user.Password),
                Role = assignedRole,
                ApprovalStatus = assignedStatus,
                Email = cleanEmail,
                FullName = Truncate((user.FullName ?? string.Empty).Trim(), 255),
                Club = Truncate(cleanClub, 255),
                Branchief = Truncate((user.Branchief ?? string.Empty).Trim(), 255),
                Phone = Truncate((user.Phone ?? string.Empty).Trim(), 64),
                Country = Truncate((user.Country ?? string.Empty).Trim(), 128),
                Degree = Truncate((user.Degree ?? string.Empty).Trim(), 64),
                IkoMembership = Truncate((user.IkoMembership ?? string.Empty).Trim(), 128),
                RejectionReason = string.Empty,
                RegisteredAt = DateTime.UtcNow.ToString("yyyy-MM-dd HH:mm")
            };

            _context.Users.Add(entity);
            await _context.SaveChangesAsync();

            var displayName = string.IsNullOrWhiteSpace(entity.FullName) ? entity.Username : entity.FullName;

            if (assignedStatus == "PENDING")
            {
                // Háttérben (nem-blokkoló sorban) küldjük ki a regisztrációs visszaigazolást, és nem szivárogtatunk ki belső SMTP hibaüzenetet!
                _emailService.EnqueueRegistrationPendingEmail(entity);
                return Ok(new
                {
                    id = entity.Id,
                    username = entity.Username,
                    displayName,
                    email = entity.Email,
                    club = entity.Club,
                    role = entity.Role,
                    approvalStatus = "PENDING",
                    emailSent = true,
                    message = "Köszönjük a regisztrációdat! A regisztrációd jelenleg szervezői elbírálás alatt áll. Automatikus visszaigazoló e-mailt küldtünk, és az elbírálás eredményéről is e-mailben értesítünk."
                });
            }

            var token = _auth.CreateToken(entity);
            return Ok(new
            {
                id = entity.Id,
                username = entity.Username,
                displayName,
                email = entity.Email,
                club = entity.Club,
                role = entity.Role,
                approvalStatus = entity.ApprovalStatus,
                token
            });
        }

        [HttpPost("{id}/resend-pending")]
        public async Task<IActionResult> ResendPendingEmail(int id)
        {
            var existing = await _context.Users.FindAsync(id);
            if (existing == null) return NotFound(new { error = "A felhasználó nem található!" });

            var emailRes = await _emailService.SendRegistrationPendingEmailAsync(existing);
            return Ok(new
            {
                id = existing.Id,
                username = existing.Username,
                approvalStatus = existing.ApprovalStatus,
                emailSent = emailRes.Sent,
                emailMessage = emailRes.Sent ? "E-mail sikeresen elküldve." : "Az e-mail kézbesítése nem sikerült. Részletek a szervernaplóban."
            });
        }

        [HttpPost("{id}/approve")]
        public async Task<IActionResult> ApproveUser(int id)
        {
            var existing = await _context.Users.FindAsync(id);
            if (existing == null) return NotFound(new { error = "A felhasználó nem található!" });

            existing.ApprovalStatus = "APPROVED";
            existing.RejectionReason = string.Empty;
            await _context.SaveChangesAsync();

            var emailRes = await _emailService.SendRegistrationApprovedEmailAsync(existing);
            return Ok(new
            {
                id = existing.Id,
                username = existing.Username,
                fullName = existing.FullName,
                club = existing.Club,
                approvalStatus = existing.ApprovalStatus,
                emailSent = emailRes.Sent,
                emailMessage = emailRes.Sent ? "Jóváhagyó e-mail sikeresen elküldve." : "A jóváhagyás mentve, de az értesítő e-mail kézbesítése nem sikerült."
            });
        }

        [HttpPost("{id}/reject")]
        public async Task<IActionResult> RejectUser(int id, [FromBody] RejectRegistrationDto? dto)
        {
            var existing = await _context.Users.FindAsync(id);
            if (existing == null) return NotFound(new { error = "A felhasználó nem található!" });
            if (AuthService.IsSuperAdmin(existing.Username))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "A KoloMarki főrendszergazda fiók nem utasítható el!" });
            }

            var defaultReason = _emailService.GetSettings(maskPassword: true).DefaultRejectionReason;
            var reason = string.IsNullOrWhiteSpace(dto?.Reason) ? defaultReason : Truncate(dto!.Reason!.Trim(), 512);

            existing.ApprovalStatus = "REJECTED";
            existing.RejectionReason = reason;
            await _context.SaveChangesAsync();

            var emailRes = await _emailService.SendRegistrationRejectedEmailAsync(existing, reason);
            return Ok(new
            {
                id = existing.Id,
                username = existing.Username,
                fullName = existing.FullName,
                club = existing.Club,
                approvalStatus = existing.ApprovalStatus,
                rejectionReason = existing.RejectionReason,
                emailSent = emailRes.Sent,
                emailMessage = emailRes.Sent ? "Elutasító e-mail sikeresen elküldve." : "Az elutasítás mentve, de az értesítő e-mail kézbesítése nem sikerült."
            });
        }

        [HttpGet("email-settings")]
        public IActionResult GetEmailSettings()
        {
            return Ok(_emailService.GetSettings(maskPassword: true));
        }

        [HttpPut("email-settings")]
        public IActionResult PutEmailSettings([FromBody] EmailService.EmailSettingsDto? dto)
        {
            if (dto == null) return BadRequest(new { error = "Hiányzó e-mail beállítások." });
            var (ok, err, saved) = _emailService.TrySaveSettings(dto);
            if (!ok) return BadRequest(new { error = err });
            return Ok(saved);
        }

        [HttpPost("test-email")]
        public async Task<IActionResult> SendTestEmail([FromBody] TestEmailDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.ToEmail))
            {
                return BadRequest(new { error = "Add meg a teszt e-mail címzettjét!" });
            }

            var res = await _emailService.SendTestEmailAsync(dto.ToEmail);
            return Ok(new
            {
                sent = res.Sent,
                message = res.Sent
                    ? $"Teszt e-mail sikeresen elküldve a(z) {dto.ToEmail.Trim()} címre."
                    : "A teszt e-mail küldése sikertelen volt. Ellenőrizd az SMTP beállításokat és a szervernaplót."
            });
        }

        [HttpPut("{id}")]
        public async Task<IActionResult> PutUser(int id, [FromBody] UserUpsertDto? user)
        {
            if (user == null || id != user.Id) return BadRequest();
            var existing = await _context.Users.FindAsync(id);
            if (existing == null) return NotFound();

            var caller = await _auth.ValidateRequestAsync(HttpContext, _context);
            bool callerIsSuperAdmin = caller.Valid && caller.Role == "ADMIN" && AuthService.IsSuperAdmin(caller.Username);

            // Másodlagos ADMIN sem a meglévő KoloMarki fiókot nem szerkesztheti, sem más fiókot nem nevezhet át KoloMarki-ra!
            var targetUsername = string.IsNullOrWhiteSpace(user.Username) ? existing.Username : user.Username.Trim();
            var targetEmail = string.IsNullOrWhiteSpace(user.Email) ? existing.Email : user.Email.Trim();

            if ((AuthService.IsSuperAdmin(existing.Username) ||
                 AuthService.IsSuperAdmin(targetUsername) ||
                 AuthService.IsSuperAdmin(targetEmail)) && !callerIsSuperAdmin)
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "A KoloMarki főrendszergazda fiókot és nevet kizárólag a főrendszergazda módosíthatja!" });
            }

            if (targetUsername.Length > 255 || targetEmail.Length > 255)
            {
                return BadRequest(new { error = "A felhasználónév vagy e-mail cím túl hosszú!" });
            }

            if (!string.IsNullOrWhiteSpace(targetEmail) && targetEmail.Contains('@') && !EmailService.IsLikelyEmail(targetEmail))
            {
                return BadRequest(new { error = "Az e-mail cím formátuma érvénytelen!" });
            }

            // Kis- és nagybetű-független egyediség biztosítása a Username és Email mezőkre
            var uLower = targetUsername.ToLower();
            var eLower = targetEmail.ToLower();
            bool conflict = await _context.Users
                .AsNoTracking()
                .AnyAsync(u => u.Id != id && (
                    u.Username.ToLower() == uLower ||
                    (eLower != string.Empty && (u.Username.ToLower() == eLower || (u.Email != string.Empty && u.Email.ToLower() == eLower))) ||
                    (u.Email != string.Empty && u.Email.ToLower() == uLower)));

            if (conflict)
            {
                return Conflict(new { error = "Ezzel a felhasználónévvel vagy e-mail címmel már létezik másik felhasználó!" });
            }

            // A KoloMarki fiók nem nevezhető át másra és nem fokozható le ADMIN/APPROVED státuszból
            if (AuthService.IsSuperAdmin(existing.Username))
            {
                existing.Username = "KoloMarki";
                existing.Role = "ADMIN";
                existing.ApprovalStatus = "APPROVED";
            }
            else
            {
                existing.Username = targetUsername;
                if (!string.IsNullOrWhiteSpace(user.Role))
                {
                    existing.Role = AuthService.NormalizeRole(user.Role);
                }
                if (!string.IsNullOrWhiteSpace(user.ApprovalStatus))
                {
                    existing.ApprovalStatus = AuthService.NormalizeApprovalStatus(user.ApprovalStatus);
                }
            }

            if (!string.IsNullOrWhiteSpace(user.Password))
            {
                if (IsPasswordOversized(user.Password))
                {
                    return BadRequest(new { error = $"A jelszó legfeljebb {AuthService.MaxPasswordLength} karakter lehet!" });
                }
                if (AuthService.IsPasswordHashed(user.Password))
                {
                    return BadRequest(new { error = "Közvetlen jelszóhash megadása nem engedélyezett; adj meg új nyílt szövegű jelszót!" });
                }
                if (user.Password.Length < 4)
                {
                    return BadRequest(new { error = "A jelszónak legalább 4 karakter hosszúnak kell lennie!" });
                }
                existing.Password = AuthService.HashPassword(user.Password);
            }

            if (!string.IsNullOrWhiteSpace(user.Email)) existing.Email = targetEmail;
            if (user.FullName != null && !string.IsNullOrWhiteSpace(user.FullName)) existing.FullName = Truncate(user.FullName.Trim(), 255);
            if (user.Club != null && !string.IsNullOrWhiteSpace(user.Club)) existing.Club = Truncate(user.Club.Trim(), 255);
            if (user.Branchief != null && !string.IsNullOrWhiteSpace(user.Branchief)) existing.Branchief = Truncate(user.Branchief.Trim(), 255);
            if (user.Phone != null && !string.IsNullOrWhiteSpace(user.Phone)) existing.Phone = Truncate(user.Phone.Trim(), 64);
            if (user.Country != null && !string.IsNullOrWhiteSpace(user.Country)) existing.Country = Truncate(user.Country.Trim(), 128);
            if (user.Degree != null && !string.IsNullOrWhiteSpace(user.Degree)) existing.Degree = Truncate(user.Degree.Trim(), 64);
            if (user.IkoMembership != null && !string.IsNullOrWhiteSpace(user.IkoMembership)) existing.IkoMembership = Truncate(user.IkoMembership.Trim(), 128);
            if (user.RejectionReason != null) existing.RejectionReason = Truncate(user.RejectionReason.Trim(), 512);

            await _context.SaveChangesAsync();
            return NoContent();
        }

        [HttpDelete("{id}")]
        public async Task<IActionResult> DeleteUser(int id)
        {
            var user = await _context.Users.FindAsync(id);
            if (user == null) return NotFound();
            if (AuthService.IsSuperAdmin(user.Username))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "A KoloMarki főrendszergazda fiók nem törölhető!" });
            }
            _context.Users.Remove(user);
            await _context.SaveChangesAsync();
            return NoContent();
        }

        private static bool IsPasswordOversized(string pwd) => pwd.Length > AuthService.MaxPasswordLength;

        private static string Truncate(string value, int maxLen) =>
            value.Length <= maxLen ? value : value.Substring(0, maxLen);
    }
}
