using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Versenyrendszer.Models;

namespace Versenyrendszer.Services
{
    public class WebAuthnService
    {
        private const int MaxChallenges = 2048;
        private static readonly TimeSpan ChallengeLifetime = TimeSpan.FromMinutes(5);
        private static readonly TimeSpan TotpSetupLifetime = TimeSpan.FromMinutes(10);
        private const string RecoveryAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        private const string Base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

        private readonly IDataProtector _totpProtector;
        private readonly ConcurrentDictionary<string, ChallengeEntry> _challenges = new(StringComparer.Ordinal);
        private readonly ConcurrentDictionary<int, PendingTotpEntry> _pendingTotpSetups = new();
        private readonly ConcurrentDictionary<int, long> _lastUsedTotpStep = new();

        public WebAuthnService(IDataProtectionProvider dataProtectionProvider)
        {
            _totpProtector = dataProtectionProvider.CreateProtector("TatamiMaster.TotpSecret.v1");
        }

        private sealed class PendingTotpEntry
        {
            public required string Base32Secret { get; init; }
            public required DateTime ExpiresAtUtc { get; init; }
        }

        public sealed record RpContext(string RpId, string RpName, HashSet<string> AllowedOrigins);

        private sealed class ChallengeEntry
        {
            public required string ChallengeId { get; init; }
            public required string ChallengeB64Url { get; init; }
            public required string Purpose { get; init; } // "reg" | "login-2fa" | "passkey-login"
            public required int UserId { get; init; } // 0 if discoverable passkey-login without username
            public required string RpId { get; init; }
            public required DateTime ExpiresAtUtc { get; init; }
        }

        public sealed class RegistrationVerifyResult
        {
            public bool Success { get; init; }
            public string Error { get; init; } = string.Empty;
            public string CredentialId { get; init; } = string.Empty;
            public string PublicKeySpki { get; init; } = string.Empty;
            public int Algorithm { get; init; } = -7;
            public uint SignCount { get; init; }
        }

        public sealed class AssertionVerifyResult
        {
            public bool Success { get; init; }
            public string Error { get; init; } = string.Empty;
            public uint NewSignCount { get; init; }
        }

        public static bool IsBiometricEligibleRole(string? role)
        {
            var normalized = AuthService.NormalizeRole(role);
            return normalized == "ADMIN" || normalized == "COACH";
        }

        public static RpContext ResolveRpContext(HttpContext context, bool isDevelopment)
        {
            var rawHost = context.Request.Host.Host ?? string.Empty;
            var host = rawHost.Trim().ToLowerInvariant();
            var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            if (host == "tatamimaster.hu" || host == "www.tatamimaster.hu")
            {
                allowed.Add("https://tatamimaster.hu");
                allowed.Add("https://www.tatamimaster.hu");
                return new RpContext("tatamimaster.hu", "TATAMI MASTER™", allowed);
            }

            if (isDevelopment && (host == "localhost" || host == "127.0.0.1" || host == "::1"))
            {
                var portPart = context.Request.Host.Port.HasValue ? $":{context.Request.Host.Port.Value}" : string.Empty;
                var scheme = context.Request.IsHttps ? "https" : context.Request.Scheme;
                allowed.Add($"{scheme}://{host}{portPart}");
                if (host == "localhost")
                {
                    allowed.Add($"https://localhost{portPart}");
                    allowed.Add($"http://localhost{portPart}");
                }
                var rpId = host == "::1" ? "localhost" : host;
                return new RpContext(rpId, "TATAMI MASTER™ (Dev)", allowed);
            }

            if (isDevelopment && !string.IsNullOrWhiteSpace(host))
            {
                var portPart = context.Request.Host.Port.HasValue ? $":{context.Request.Host.Port.Value}" : string.Empty;
                var scheme = context.Request.IsHttps ? "https" : context.Request.Scheme;
                allowed.Add($"{scheme}://{host}{portPart}");
                return new RpContext(host, "TATAMI MASTER™ (Dev)", allowed);
            }

            // Fallback: ha nem ismert hostról érkezett a kérés élesben, fail-closed módon csak a hivatalos origin engedélyezett
            allowed.Add("https://tatamimaster.hu");
            allowed.Add("https://www.tatamimaster.hu");
            return new RpContext("tatamimaster.hu", "TATAMI MASTER™", allowed);
        }

        private ChallengeEntry IssueChallenge(string purpose, int userId, string rpId)
        {
            PruneChallenges();
            var challengeBytes = RandomNumberGenerator.GetBytes(32);
            var idBytes = RandomNumberGenerator.GetBytes(24);
            var entry = new ChallengeEntry
            {
                ChallengeId = Base64UrlEncode(idBytes),
                ChallengeB64Url = Base64UrlEncode(challengeBytes),
                Purpose = purpose,
                UserId = userId,
                RpId = rpId,
                ExpiresAtUtc = DateTime.UtcNow.Add(ChallengeLifetime)
            };
            _challenges[entry.ChallengeId] = entry;
            return entry;
        }

        private bool TryConsumeChallenge(string? challengeId, string expectedPurpose, out ChallengeEntry? entry)
        {
            entry = null;
            if (string.IsNullOrWhiteSpace(challengeId) || challengeId.Length > 128)
            {
                return false;
            }
            if (!_challenges.TryRemove(challengeId.Trim(), out var found))
            {
                return false;
            }
            if (found.ExpiresAtUtc <= DateTime.UtcNow)
            {
                return false;
            }
            if (!string.Equals(found.Purpose, expectedPurpose, StringComparison.Ordinal))
            {
                return false;
            }
            entry = found;
            return true;
        }

        public string IssueMfaSessionOnly(HttpContext httpContext, bool isDevelopment, User user)
        {
            var rp = ResolveRpContext(httpContext, isDevelopment);
            var challenge = IssueChallenge("login-2fa", user.Id, rp.RpId);
            return challenge.ChallengeId;
        }

        public static bool HasTotpConfigured(User user)
        {
            return !string.IsNullOrWhiteSpace(user.TotpSecret);
        }

        public (string Base32Secret, string OtpAuthUri) BeginTotpSetup(User user)
        {
            if (_pendingTotpSetups.Count > MaxChallenges)
            {
                var now = DateTime.UtcNow;
                foreach (var kv in _pendingTotpSetups)
                {
                    if (kv.Value.ExpiresAtUtc <= now) _pendingTotpSetups.TryRemove(kv.Key, out _);
                }
            }

            var secretBytes = RandomNumberGenerator.GetBytes(20); // 160-bit RFC 4226/6238 ajánlott kulcs
            var base32 = Base32Encode(secretBytes);
            _pendingTotpSetups[user.Id] = new PendingTotpEntry
            {
                Base32Secret = base32,
                ExpiresAtUtc = DateTime.UtcNow.Add(TotpSetupLifetime)
            };

            var accountLabel = Uri.EscapeDataString($"TATAMI MASTER:{user.Username}");
            var issuer = Uri.EscapeDataString("TATAMI MASTER");
            var otpAuthUri = $"otpauth://totp/{accountLabel}?secret={base32}&issuer={issuer}&algorithm=SHA1&digits=6&period=30";
            return (base32, otpAuthUri);
        }

        public bool ConfirmTotpSetup(User user, string? code, out string error)
        {
            error = string.Empty;
            if (!_pendingTotpSetups.TryGetValue(user.Id, out var pending) || pending.ExpiresAtUtc <= DateTime.UtcNow)
            {
                _pendingTotpSetups.TryRemove(user.Id, out _);
                error = "A hitelesítő kulcs beállítási ideje lejárt. Kattints újra a létrehozásra!";
                return false;
            }

            if (!VerifyTotpCodeAgainstSecret(pending.Base32Secret, code, user.Id, trackReplay: true))
            {
                error = "Hibás 6 jegyű kód! Ellenőrizd, hogy az eszközödön pontos-e az óra, és írd be a jelenlegi 6 számjegyet.";
                return false;
            }

            _pendingTotpSetups.TryRemove(user.Id, out _);
            user.TotpSecret = _totpProtector.Protect(pending.Base32Secret);
            user.TwoFactorEnabled = true;
            return true;
        }

        public bool VerifyUserTotp(User user, string? code)
        {
            if (string.IsNullOrWhiteSpace(user.TotpSecret)) return false;
            string plainSecret;
            try
            {
                plainSecret = _totpProtector.Unprotect(user.TotpSecret);
            }
            catch
            {
                return false;
            }

            return VerifyTotpCodeAgainstSecret(plainSecret, code, user.Id, trackReplay: true);
        }

        private bool VerifyTotpCodeAgainstSecret(string base32Secret, string? rawCode, int userId, bool trackReplay)
        {
            var digits = NormalizeDigits(rawCode);
            if (digits.Length != 6) return false;

            byte[] keyBytes;
            try
            {
                keyBytes = Base32Decode(base32Secret);
            }
            catch
            {
                return false;
            }

            long currentStep = DateTimeOffset.UtcNow.ToUnixTimeSeconds() / 30;
            // ±1 időablak (30 mp) tűrés a kisebb óraeltérésekhez
            for (long offset = -1; offset <= 1; offset++)
            {
                long step = currentStep + offset;
                if (step < 0) continue;
                var expected = ComputeTotpCode(keyBytes, step);
                if (CryptographicOperations.FixedTimeEquals(
                    Encoding.ASCII.GetBytes(digits),
                    Encoding.ASCII.GetBytes(expected)))
                {
                    if (trackReplay)
                    {
                        if (_lastUsedTotpStep.TryGetValue(userId, out long prevStep) && step <= prevStep)
                        {
                            // Már felhasznált egyszeri TOTP időablak visszajátszás elleni védelme
                            return false;
                        }
                        if (_lastUsedTotpStep.Count > MaxChallenges)
                        {
                            _lastUsedTotpStep.Clear();
                        }
                        _lastUsedTotpStep[userId] = step;
                    }
                    return true;
                }
            }
            return false;
        }

        private static string ComputeTotpCode(byte[] key, long timeStep)
        {
            Span<byte> counter = stackalloc byte[8];
            BinaryPrimitives.WriteInt64BigEndian(counter, timeStep);
            Span<byte> hash = stackalloc byte[20];
            HMACSHA1.HashData(key, counter, hash);
            int offset = hash[19] & 0x0F;
            int binary =
                ((hash[offset] & 0x7F) << 24) |
                ((hash[offset + 1] & 0xFF) << 16) |
                ((hash[offset + 2] & 0xFF) << 8) |
                (hash[offset + 3] & 0xFF);
            int otp = binary % 1_000_000;
            return otp.ToString("D6");
        }

        private static string NormalizeDigits(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
            var sb = new StringBuilder(6);
            foreach (char c in raw)
            {
                if (c >= '0' && c <= '9') sb.Append(c);
            }
            return sb.ToString();
        }

        private static string Base32Encode(byte[] data)
        {
            if (data.Length == 0) return string.Empty;
            var sb = new StringBuilder((data.Length * 8 + 4) / 5);
            int buffer = data[0];
            int next = 1;
            int bitsLeft = 8;
            while (bitsLeft > 0 || next < data.Length)
            {
                if (bitsLeft < 5)
                {
                    if (next < data.Length)
                    {
                        buffer <<= 8;
                        buffer |= data[next++] & 0xFF;
                        bitsLeft += 8;
                    }
                    else
                    {
                        int pad = 5 - bitsLeft;
                        buffer <<= pad;
                        bitsLeft += pad;
                    }
                }
                int idx = 0x1F & (buffer >> (bitsLeft - 5));
                bitsLeft -= 5;
                sb.Append(Base32Alphabet[idx]);
            }
            return sb.ToString();
        }

        private static byte[] Base32Decode(string input)
        {
            var clean = input.Trim().TrimEnd('=').ToUpperInvariant();
            if (clean.Length == 0) return Array.Empty<byte>();
            var bytes = new List<byte>((clean.Length * 5) / 8);
            int buffer = 0;
            int bitsLeft = 0;
            foreach (char c in clean)
            {
                int val = Base32Alphabet.IndexOf(c);
                if (val < 0) throw new FormatException("Érvénytelen Base32 karakter.");
                buffer = (buffer << 5) | val;
                bitsLeft += 5;
                if (bitsLeft >= 8)
                {
                    bytes.Add((byte)((buffer >> (bitsLeft - 8)) & 0xFF));
                    bitsLeft -= 8;
                }
            }
            return bytes.ToArray();
        }

        public bool ConsumeChallenge(string? challengeId, string expectedPurpose)
        {
            return TryConsumeChallenge(challengeId, expectedPurpose, out _);
        }

        public bool PeekChallengeUserId(string? challengeId, string expectedPurpose, out int userId)
        {
            userId = 0;
            if (string.IsNullOrWhiteSpace(challengeId)) return false;
            if (!_challenges.TryGetValue(challengeId.Trim(), out var found)) return false;
            if (found.ExpiresAtUtc <= DateTime.UtcNow)
            {
                _challenges.TryRemove(challengeId.Trim(), out _);
                return false;
            }
            if (!string.Equals(found.Purpose, expectedPurpose, StringComparison.Ordinal)) return false;
            userId = found.UserId;
            return true;
        }

        private void PruneChallenges()
        {
            if (_challenges.Count < MaxChallenges / 2) return;
            var now = DateTime.UtcNow;
            foreach (var kv in _challenges)
            {
                if (kv.Value.ExpiresAtUtc <= now)
                {
                    _challenges.TryRemove(kv.Key, out _);
                }
            }
            if (_challenges.Count >= MaxChallenges)
            {
                foreach (var kv in _challenges.Take(256))
                {
                    _challenges.TryRemove(kv.Key, out _);
                }
            }
        }

        public object CreateRegistrationOptions(
            HttpContext httpContext,
            bool isDevelopment,
            User user,
            IReadOnlyList<WebAuthnCredential> existingCredentials,
            out string challengeId)
        {
            var rp = ResolveRpContext(httpContext, isDevelopment);
            var challenge = IssueChallenge("reg", user.Id, rp.RpId);
            challengeId = challenge.ChallengeId;

            var userHandleBytes = BitConverter.GetBytes(user.Id);
            var displayName = string.IsNullOrWhiteSpace(user.FullName) ? user.Username : user.FullName;

            return new
            {
                challenge = challenge.ChallengeB64Url,
                rp = new
                {
                    id = rp.RpId,
                    name = rp.RpName
                },
                user = new
                {
                    id = Base64UrlEncode(userHandleBytes),
                    name = user.Username,
                    displayName
                },
                pubKeyCredParams = new[]
                {
                    new { type = "public-key", alg = -7 },
                    new { type = "public-key", alg = -257 }
                },
                timeout = 120000,
                attestation = "none",
                excludeCredentials = existingCredentials.Select(c => new
                {
                    type = "public-key",
                    id = c.CredentialId,
                    transports = ParseTransports(c.Transports)
                }).ToArray(),
                authenticatorSelection = new
                {
                    residentKey = "preferred",
                    requireResidentKey = false,
                    userVerification = "required"
                }
            };
        }

        public object CreateTwoFactorLoginOptions(
            HttpContext httpContext,
            bool isDevelopment,
            User user,
            IReadOnlyList<WebAuthnCredential> credentials,
            out string mfaToken)
        {
            var rp = ResolveRpContext(httpContext, isDevelopment);
            var challenge = IssueChallenge("login-2fa", user.Id, rp.RpId);
            mfaToken = challenge.ChallengeId;

            return BuildRequestOptionsPayload(rp.RpId, challenge.ChallengeB64Url, credentials);
        }

        public object CreatePasskeyLoginOptions(
            HttpContext httpContext,
            bool isDevelopment,
            User? optionalUser,
            IReadOnlyList<WebAuthnCredential> credentials,
            out string challengeId)
        {
            var rp = ResolveRpContext(httpContext, isDevelopment);
            var challenge = IssueChallenge("passkey-login", optionalUser?.Id ?? 0, rp.RpId);
            challengeId = challenge.ChallengeId;

            return BuildRequestOptionsPayload(rp.RpId, challenge.ChallengeB64Url, credentials);
        }

        private static object BuildRequestOptionsPayload(
            string rpId,
            string challengeB64Url,
            IReadOnlyList<WebAuthnCredential> credentials)
        {
            return new
            {
                challenge = challengeB64Url,
                rpId,
                timeout = 120000,
                userVerification = "required",
                allowCredentials = credentials.Select(c => new
                {
                    type = "public-key",
                    id = c.CredentialId,
                    transports = ParseTransports(c.Transports)
                }).ToArray()
            };
        }

        public RegistrationVerifyResult VerifyRegistration(
            HttpContext httpContext,
            bool isDevelopment,
            string? challengeId,
            int expectedUserId,
            string? clientDataJsonB64Url,
            string? attestationObjectB64Url)
        {
            if (!TryConsumeChallenge(challengeId, "reg", out var challenge) || challenge == null)
            {
                return new RegistrationVerifyResult { Error = "A biometrikus párosítási munkamenet lejárt. Próbáld újra!" };
            }
            if (challenge.UserId != expectedUserId)
            {
                return new RegistrationVerifyResult { Error = "Érvénytelen felhasználói munkamenet." };
            }

            var rp = ResolveRpContext(httpContext, isDevelopment);
            if (!string.Equals(rp.RpId, challenge.RpId, StringComparison.OrdinalIgnoreCase))
            {
                return new RegistrationVerifyResult { Error = "A domain azonosító megváltozott a párosítás közben." };
            }

            if (!ValidateClientDataJson(clientDataJsonB64Url, "webauthn.create", challenge.ChallengeB64Url, rp.AllowedOrigins, out _, out var clientErr))
            {
                return new RegistrationVerifyResult { Error = clientErr };
            }

            byte[] attObjBytes;
            try
            {
                attObjBytes = Base64UrlDecode(attestationObjectB64Url ?? string.Empty);
            }
            catch
            {
                return new RegistrationVerifyResult { Error = "Hibás WebAuthn attestation adat." };
            }

            if (attObjBytes.Length < 16 || attObjBytes.Length > 32_768)
            {
                return new RegistrationVerifyResult { Error = "Érvénytelen méretű attestation adat." };
            }

            try
            {
                var reader = new MinimalCborReader(attObjBytes);
                var attMap = reader.ReadMap();
                if (!TryGetCborBytes(attMap, "authData", out var authData) || authData.Length < 55)
                {
                    return new RegistrationVerifyResult { Error = "Hiányzó hitelesítő adatok (authData)." };
                }

                // 1. RP ID Hash ellenőrzése
                var expectedRpHash = SHA256.HashData(Encoding.UTF8.GetBytes(rp.RpId));
                if (!CryptographicOperations.FixedTimeEquals(authData.AsSpan(0, 32), expectedRpHash))
                {
                    return new RegistrationVerifyResult { Error = "A hitelesítő nem ehhez a domainhez készült." };
                }

                // 2. Flags ellenőrzése: UP (0x01), UV (0x04), AT (0x40)
                byte flags = authData[32];
                if ((flags & 0x01) == 0 || (flags & 0x04) == 0 || (flags & 0x40) == 0)
                {
                    return new RegistrationVerifyResult { Error = "Az eszköz nem igazolta a biometrikus / PIN hitelesítést (UV kötelező)." };
                }

                uint signCount = BinaryPrimitives.ReadUInt32BigEndian(authData.AsSpan(33, 4));
                ushort credIdLen = BinaryPrimitives.ReadUInt16BigEndian(authData.AsSpan(53, 2));
                if (credIdLen < 16 || credIdLen > 380 || 55 + credIdLen >= authData.Length)
                {
                    return new RegistrationVerifyResult { Error = "Érvénytelen hitelesítő azonosító hossz." };
                }

                var credIdBytes = authData.AsSpan(55, credIdLen).ToArray();
                var coseKeyOffset = 55 + credIdLen;
                var coseReader = new MinimalCborReader(authData.AsMemory(coseKeyOffset));
                var coseMap = coseReader.ReadIntKeyMap();

                if (!TryGetCborLong(coseMap, 1, out long kty) || !TryGetCborLong(coseMap, 3, out long alg))
                {
                    return new RegistrationVerifyResult { Error = "Nem támogatott kulcsformátum." };
                }

                string spkiBase64;
                if (kty == 2 && alg == -7)
                {
                    // EC2 / P-256 / ES256
                    if (!TryGetCborLong(coseMap, -1, out long crv) || crv != 1 ||
                        !TryGetCborBytes(coseMap, -2, out var x) || x.Length != 32 ||
                        !TryGetCborBytes(coseMap, -3, out var y) || y.Length != 32)
                    {
                        return new RegistrationVerifyResult { Error = "Érvénytelen P-256 elliptikus görbe kulcs." };
                    }

                    using var ecdsa = ECDsa.Create(new ECParameters
                    {
                        Curve = ECCurve.NamedCurves.nistP256,
                        Q = new ECPoint { X = x, Y = y }
                    });
                    spkiBase64 = Convert.ToBase64String(ecdsa.ExportSubjectPublicKeyInfo());
                }
                else if (kty == 3 && alg == -257)
                {
                    // RSA / RS256
                    if (!TryGetCborBytes(coseMap, -1, out var modulus) ||
                        !TryGetCborBytes(coseMap, -2, out var exponent) ||
                        modulus.Length < 256)
                    {
                        return new RegistrationVerifyResult { Error = "Érvénytelen vagy gyenge RSA kulcs (min. 2048 bit szükséges)." };
                    }

                    using var rsa = RSA.Create(new RSAParameters
                    {
                        Modulus = modulus,
                        Exponent = exponent
                    });
                    spkiBase64 = Convert.ToBase64String(rsa.ExportSubjectPublicKeyInfo());
                }
                else
                {
                    return new RegistrationVerifyResult { Error = "Az eszköz által használt aláírási algoritmus nem támogatott (ES256 vagy RS256 szükséges)." };
                }

                return new RegistrationVerifyResult
                {
                    Success = true,
                    CredentialId = Base64UrlEncode(credIdBytes),
                    PublicKeySpki = spkiBase64,
                    Algorithm = (int)alg,
                    SignCount = signCount
                };
            }
            catch
            {
                return new RegistrationVerifyResult { Error = "A WebAuthn regisztrációs adat feldolgozása sikertelen." };
            }
        }

        public AssertionVerifyResult VerifyAssertion(
            HttpContext httpContext,
            bool isDevelopment,
            string? challengeId,
            string expectedPurpose,
            WebAuthnCredential credential,
            string? clientDataJsonB64Url,
            string? authenticatorDataB64Url,
            string? signatureB64Url,
            out int boundUserId)
        {
            boundUserId = 0;
            if (!TryConsumeChallenge(challengeId, expectedPurpose, out var challenge) || challenge == null)
            {
                return new AssertionVerifyResult { Error = "A biometrikus azonosítási munkamenet lejárt. Próbáld újra!" };
            }

            boundUserId = challenge.UserId;
            if (expectedPurpose == "login-2fa" && credential.UserId != challenge.UserId)
            {
                return new AssertionVerifyResult { Error = "A hitelesítő kulcs nem ehhez a fiókhoz tartozik." };
            }
            if (expectedPurpose == "passkey-login" && challenge.UserId > 0 && credential.UserId != challenge.UserId)
            {
                return new AssertionVerifyResult { Error = "A Passkey nem a megadott felhasználói fiókhoz tartozik." };
            }

            var rp = ResolveRpContext(httpContext, isDevelopment);
            if (!string.Equals(rp.RpId, challenge.RpId, StringComparison.OrdinalIgnoreCase))
            {
                return new AssertionVerifyResult { Error = "Érvénytelen domain kontextus." };
            }

            if (!ValidateClientDataJson(clientDataJsonB64Url, "webauthn.get", challenge.ChallengeB64Url, rp.AllowedOrigins, out var clientDataBytes, out var clientErr))
            {
                return new AssertionVerifyResult { Error = clientErr };
            }

            byte[] authData;
            byte[] signature;
            byte[] spkiBytes;
            try
            {
                authData = Base64UrlDecode(authenticatorDataB64Url ?? string.Empty);
                signature = Base64UrlDecode(signatureB64Url ?? string.Empty);
                spkiBytes = Convert.FromBase64String(credential.PublicKeySpki);
            }
            catch
            {
                return new AssertionVerifyResult { Error = "Hibás WebAuthn aláírási adat." };
            }

            if (authData.Length < 37 || authData.Length > 4096 || signature.Length < 32 || signature.Length > 1024)
            {
                return new AssertionVerifyResult { Error = "Érvénytelen méretű WebAuthn aláírás." };
            }

            var expectedRpHash = SHA256.HashData(Encoding.UTF8.GetBytes(rp.RpId));
            if (!CryptographicOperations.FixedTimeEquals(authData.AsSpan(0, 32), expectedRpHash))
            {
                return new AssertionVerifyResult { Error = "A hitelesítő domain kivonata nem egyezik." };
            }

            byte flags = authData[32];
            if ((flags & 0x01) == 0 || (flags & 0x04) == 0)
            {
                return new AssertionVerifyResult { Error = "A biometrikus ellenőrzés (Face ID / ujjlenyomat / PIN) nem teljesült." };
            }

            uint newSignCount = BinaryPrimitives.ReadUInt32BigEndian(authData.AsSpan(33, 4));
            if ((credential.SignCount > 0 || newSignCount > 0) && newSignCount <= credential.SignCount)
            {
                return new AssertionVerifyResult { Error = "Biztonsági hiba: lehetséges klónozott hitelesítő eszköz (SignCount visszalépés)." };
            }

            var clientDataHash = SHA256.HashData(clientDataBytes);
            var signedPayload = new byte[authData.Length + clientDataHash.Length];
            Buffer.BlockCopy(authData, 0, signedPayload, 0, authData.Length);
            Buffer.BlockCopy(clientDataHash, 0, signedPayload, authData.Length, clientDataHash.Length);

            bool validSig = false;
            try
            {
                if (credential.Algorithm == -7)
                {
                    using var ecdsa = ECDsa.Create();
                    ecdsa.ImportSubjectPublicKeyInfo(spkiBytes, out _);
                    validSig = ecdsa.VerifyData(signedPayload, signature, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
                }
                else if (credential.Algorithm == -257)
                {
                    using var rsa = RSA.Create();
                    rsa.ImportSubjectPublicKeyInfo(spkiBytes, out _);
                    validSig = rsa.VerifyData(signedPayload, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
                }
            }
            catch
            {
                validSig = false;
            }

            if (!validSig)
            {
                return new AssertionVerifyResult { Error = "A kriptográfiai aláírás ellenőrzése sikertelen." };
            }

            return new AssertionVerifyResult
            {
                Success = true,
                NewSignCount = newSignCount
            };
        }

        public static List<string> GenerateRecoveryCodes(User user, int count = 8)
        {
            var plainCodes = new List<string>(count);
            var hashedEntries = new List<string>(count);
            Span<byte> rnd = stackalloc byte[8];
            var chars = new char[8];

            for (int i = 0; i < count; i++)
            {
                RandomNumberGenerator.Fill(rnd);
                for (int j = 0; j < 8; j++)
                {
                    chars[j] = RecoveryAlphabet[rnd[j] % RecoveryAlphabet.Length];
                }
                var formatted = $"{new string(chars, 0, 4)}-{new string(chars, 4, 4)}";
                plainCodes.Add(formatted);

                var normalized = NormalizeRecoveryCode(formatted);
                var salt = RandomNumberGenerator.GetBytes(16);
                var digest = ComputeRecoveryDigest(salt, normalized);
                hashedEntries.Add($"{Convert.ToBase64String(salt)}:{Convert.ToBase64String(digest)}");
            }

            user.RecoveryCodesJson = JsonSerializer.Serialize(hashedEntries);
            return plainCodes;
        }

        public static int CountRecoveryCodes(User user)
        {
            return ParseRecoveryHashes(user.RecoveryCodesJson).Count;
        }

        public static bool ConsumeRecoveryCode(User user, string? inputCode, out int remainingCount)
        {
            var hashes = ParseRecoveryHashes(user.RecoveryCodesJson);
            remainingCount = hashes.Count;
            var normalized = NormalizeRecoveryCode(inputCode);
            if (normalized.Length != 8 || hashes.Count == 0)
            {
                return false;
            }

            int matchedIndex = -1;
            for (int i = 0; i < hashes.Count; i++)
            {
                var parts = hashes[i].Split(':');
                if (parts.Length != 2) continue;
                try
                {
                    var salt = Convert.FromBase64String(parts[0]);
                    var expected = Convert.FromBase64String(parts[1]);
                    var actual = ComputeRecoveryDigest(salt, normalized);
                    if (CryptographicOperations.FixedTimeEquals(actual, expected))
                    {
                        matchedIndex = i;
                        break;
                    }
                }
                catch
                {
                }
            }

            if (matchedIndex < 0)
            {
                return false;
            }

            hashes.RemoveAt(matchedIndex);
            user.RecoveryCodesJson = JsonSerializer.Serialize(hashes);
            remainingCount = hashes.Count;
            return true;
        }

        private static List<string> ParseRecoveryHashes(string? json)
        {
            if (string.IsNullOrWhiteSpace(json)) return new List<string>();
            try
            {
                return JsonSerializer.Deserialize<List<string>>(json) ?? new List<string>();
            }
            catch
            {
                return new List<string>();
            }
        }

        private static string NormalizeRecoveryCode(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
            var sb = new StringBuilder(8);
            foreach (char c in raw.Trim().ToUpperInvariant())
            {
                if (char.IsLetterOrDigit(c)) sb.Append(c);
            }
            return sb.ToString();
        }

        private static byte[] ComputeRecoveryDigest(byte[] salt, string normalizedCode)
        {
            var codeBytes = Encoding.UTF8.GetBytes(normalizedCode);
            var combined = new byte[salt.Length + codeBytes.Length];
            Buffer.BlockCopy(salt, 0, combined, 0, salt.Length);
            Buffer.BlockCopy(codeBytes, 0, combined, salt.Length, codeBytes.Length);
            return SHA256.HashData(combined);
        }

        private static bool ValidateClientDataJson(
            string? clientDataJsonB64Url,
            string expectedType,
            string expectedChallengeB64Url,
            HashSet<string> allowedOrigins,
            out byte[] rawBytes,
            out string error)
        {
            rawBytes = Array.Empty<byte>();
            error = string.Empty;
            try
            {
                rawBytes = Base64UrlDecode(clientDataJsonB64Url ?? string.Empty);
                if (rawBytes.Length < 10 || rawBytes.Length > 8192)
                {
                    error = "Érvénytelen clientDataJSON hossz.";
                    return false;
                }

                using var doc = JsonDocument.Parse(rawBytes);
                var root = doc.RootElement;
                var type = root.TryGetProperty("type", out var tp) ? tp.GetString() : null;
                var challenge = root.TryGetProperty("challenge", out var cp) ? cp.GetString() : null;
                var origin = root.TryGetProperty("origin", out var op) ? op.GetString() : null;

                if (!string.Equals(type, expectedType, StringComparison.Ordinal))
                {
                    error = "Érvénytelen WebAuthn művelettípus.";
                    return false;
                }

                var providedCh = Encoding.UTF8.GetBytes(challenge ?? string.Empty);
                var expectedCh = Encoding.UTF8.GetBytes(expectedChallengeB64Url);
                if (!CryptographicOperations.FixedTimeEquals(providedCh, expectedCh))
                {
                    error = "A biztonsági kihívás (challenge) nem egyezik vagy lejárt.";
                    return false;
                }

                if (string.IsNullOrWhiteSpace(origin) || !allowedOrigins.Contains(origin.TrimEnd('/')))
                {
                    error = "A hitelesítési kérés eredete (origin) nem engedélyezett ehhez a domainhez.";
                    return false;
                }

                if (root.TryGetProperty("crossOrigin", out var coProp) &&
                    coProp.ValueKind == JsonValueKind.True)
                {
                    error = "Beágyazott (cross-origin) WebAuthn kérés nem engedélyezett.";
                    return false;
                }

                return true;
            }
            catch
            {
                error = "Érvénytelen WebAuthn clientDataJSON.";
                return false;
            }
        }

        private static string[] ParseTransports(string? transports)
        {
            if (string.IsNullOrWhiteSpace(transports))
            {
                return new[] { "internal", "hybrid" };
            }
            return transports
                .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .ToArray();
        }

        private static bool TryGetCborBytes(Dictionary<string, object?> map, string key, out byte[] value)
        {
            if (map.TryGetValue(key, out var obj) && obj is byte[] b)
            {
                value = b;
                return true;
            }
            value = Array.Empty<byte>();
            return false;
        }

        private static bool TryGetCborBytes(Dictionary<long, object?> map, long key, out byte[] value)
        {
            if (map.TryGetValue(key, out var obj) && obj is byte[] b)
            {
                value = b;
                return true;
            }
            value = Array.Empty<byte>();
            return false;
        }

        private static bool TryGetCborLong(Dictionary<long, object?> map, long key, out long value)
        {
            if (map.TryGetValue(key, out var obj) && obj is long l)
            {
                value = l;
                return true;
            }
            value = 0;
            return false;
        }

        public static string Base64UrlEncode(byte[] data)
        {
            return Convert.ToBase64String(data)
                .TrimEnd('=')
                .Replace('+', '-')
                .Replace('/', '_');
        }

        public static byte[] Base64UrlDecode(string input)
        {
            var s = input.Trim().Replace('-', '+').Replace('_', '/');
            switch (s.Length % 4)
            {
                case 2: s += "=="; break;
                case 3: s += "="; break;
            }
            return Convert.FromBase64String(s);
        }

        /// <summary>
        /// Korlátos, külső NuGet-függőség nélküli CBOR dekóder WebAuthn attestationObject és COSE_Key olvasásához.
        /// </summary>
        private ref struct MinimalCborReader
        {
            private readonly ReadOnlySpan<byte> _data;
            private int _pos;

            public MinimalCborReader(ReadOnlyMemory<byte> data)
            {
                _data = data.Span;
                _pos = 0;
            }

            public Dictionary<string, object?> ReadMap(int depth = 0)
            {
                if (depth > 8) throw new InvalidDataException("CBOR mélység túllépve.");
                var (major, len) = ReadHeader();
                if (major != 5 || len > 256) throw new InvalidDataException("CBOR map várt.");
                var dict = new Dictionary<string, object?>((int)len, StringComparer.Ordinal);
                for (ulong i = 0; i < len; i++)
                {
                    var key = ReadValue(depth + 1)?.ToString() ?? string.Empty;
                    var val = ReadValue(depth + 1);
                    dict[key] = val;
                }
                return dict;
            }

            public Dictionary<long, object?> ReadIntKeyMap(int depth = 0)
            {
                if (depth > 8) throw new InvalidDataException("CBOR mélység túllépve.");
                var (major, len) = ReadHeader();
                if (major != 5 || len > 256) throw new InvalidDataException("COSE_Key CBOR map várt.");
                var dict = new Dictionary<long, object?>((int)len);
                for (ulong i = 0; i < len; i++)
                {
                    var keyObj = ReadValue(depth + 1);
                    var val = ReadValue(depth + 1);
                    if (keyObj is long lk)
                    {
                        dict[lk] = val;
                    }
                }
                return dict;
            }

            private object? ReadValue(int depth)
            {
                if (depth > 8) throw new InvalidDataException("CBOR mélység túllépve.");
                if (_pos >= _data.Length) throw new InvalidDataException("Váratlan CBOR vége.");

                byte initial = _data[_pos];
                int major = initial >> 5;
                if ((initial & 0x1F) == 31)
                {
                    throw new InvalidDataException("Határozatlan hosszúságú CBOR nem támogatott.");
                }

                var (_, arg) = ReadHeader();
                switch (major)
                {
                    case 0: // Unsigned int
                        return checked((long)arg);
                    case 1: // Negative int: -1 - arg
                        return -1L - checked((long)arg);
                    case 2: // Byte string
                        if (arg > (ulong)(_data.Length - _pos)) throw new InvalidDataException("CBOR byte string túllépés.");
                        var bytes = _data.Slice(_pos, (int)arg).ToArray();
                        _pos += (int)arg;
                        return bytes;
                    case 3: // Text string
                        if (arg > (ulong)(_data.Length - _pos)) throw new InvalidDataException("CBOR text string túllépés.");
                        var text = Encoding.UTF8.GetString(_data.Slice(_pos, (int)arg));
                        _pos += (int)arg;
                        return text;
                    case 4: // Array
                        if (arg > 512) throw new InvalidDataException("CBOR tömb túl nagy.");
                        var list = new List<object?>((int)arg);
                        for (ulong i = 0; i < arg; i++)
                        {
                            list.Add(ReadValue(depth + 1));
                        }
                        return list;
                    case 5: // Nested Map
                        if (arg > 256) throw new InvalidDataException("CBOR map túl nagy.");
                        var map = new Dictionary<object, object?>((int)arg);
                        for (ulong i = 0; i < arg; i++)
                        {
                            var k = ReadValue(depth + 1) ?? string.Empty;
                            var v = ReadValue(depth + 1);
                            map[k] = v;
                        }
                        return map;
                    case 6: // Tag -> unwrap tagged item
                        return ReadValue(depth + 1);
                    case 7: // Simple / Boolean / Null
                        if (arg == 20) return false;
                        if (arg == 21) return true;
                        if (arg == 22 || arg == 23) return null;
                        return (long)arg;
                    default:
                        throw new InvalidDataException("Ismeretlen CBOR major típus.");
                }
            }

            private (int Major, ulong Arg) ReadHeader()
            {
                if (_pos >= _data.Length) throw new InvalidDataException("CBOR fejléc hiányos.");
                byte b = _data[_pos++];
                int major = b >> 5;
                int ai = b & 0x1F;
                if (ai < 24) return (major, (ulong)ai);
                if (ai == 24)
                {
                    if (_pos + 1 > _data.Length) throw new InvalidDataException("CBOR uint8 hiányos.");
                    return (major, _data[_pos++]);
                }
                if (ai == 25)
                {
                    if (_pos + 2 > _data.Length) throw new InvalidDataException("CBOR uint16 hiányos.");
                    ulong v = BinaryPrimitives.ReadUInt16BigEndian(_data.Slice(_pos, 2));
                    _pos += 2;
                    return (major, v);
                }
                if (ai == 26)
                {
                    if (_pos + 4 > _data.Length) throw new InvalidDataException("CBOR uint32 hiányos.");
                    ulong v = BinaryPrimitives.ReadUInt32BigEndian(_data.Slice(_pos, 4));
                    _pos += 4;
                    return (major, v);
                }
                if (ai == 27)
                {
                    if (_pos + 8 > _data.Length) throw new InvalidDataException("CBOR uint64 hiányos.");
                    ulong v = BinaryPrimitives.ReadUInt64BigEndian(_data.Slice(_pos, 8));
                    _pos += 8;
                    return (major, v);
                }
                throw new InvalidDataException("Nem támogatott CBOR additional info.");
            }
        }
    }
}
