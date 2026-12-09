using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;

namespace Versenyrendszer.Services
{
    public class AuthService
    {
        public const int MaxPasswordLength = 128;
        private const int Pbkdf2Iterations = 100_000;
        private const int SaltSize = 16;
        private const int HashSize = 32;
        private const int TokenLifetimeHours = 36;
        private const int MaxFailedAttempts = 8;
        private const int MaxRegistrationsPerWindow = 5;
        private const int MaxTrackedRateKeys = 4096;
        private static readonly TimeSpan FailureWindow = TimeSpan.FromMinutes(5);
        private static readonly TimeSpan LockoutDuration = TimeSpan.FromSeconds(120);
        private static readonly TimeSpan RegistrationWindow = TimeSpan.FromMinutes(10);

        public const string HttpContextCallerKey = "TatamiVerifiedCaller";

        public sealed class VerifiedCaller
        {
            public bool Valid { get; init; }
            public int UserId { get; init; }
            public string Username { get; init; } = string.Empty;
            public string Role { get; init; } = string.Empty;
            public string Club { get; init; } = string.Empty;
            public string ApprovalStatus { get; init; } = string.Empty;

            public static readonly VerifiedCaller Anonymous = new() { Valid = false };
        }

        private readonly byte[] _secretKey;
        private readonly ConcurrentDictionary<string, LoginAttemptState> _loginAttempts = new(StringComparer.OrdinalIgnoreCase);
        private readonly ConcurrentDictionary<string, RateWindowState> _registrationWindows = new(StringComparer.OrdinalIgnoreCase);

        private sealed class LoginAttemptState
        {
            public int Count;
            public DateTime WindowStartUtc;
            public DateTime LockedUntilUtc;
            public DateTime LastSeenUtc;
        }

        private sealed class RateWindowState
        {
            public int Count;
            public DateTime WindowStartUtc;
        }

        public AuthService(IWebHostEnvironment env)
        {
            var appDataDir = Path.Combine(env.ContentRootPath, "App_Data");
            Directory.CreateDirectory(appDataDir);
            TryRestrictDirectoryPermissions(appDataDir);
            var keyPath = Path.Combine(appDataDir, "auth_hmac.key");
            _secretKey = LoadOrCreateSecretKey(keyPath);
        }

        public static void TryRestrictDirectoryPermissions(string dirPath)
        {
            if (OperatingSystem.IsWindows()) return;
            try
            {
                File.SetUnixFileMode(dirPath, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }
            catch
            {
            }
        }

        public static void TryRestrictFilePermissions(string filePath)
        {
            if (OperatingSystem.IsWindows()) return;
            try
            {
                File.SetUnixFileMode(filePath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            catch
            {
            }
        }

        private static byte[] LoadOrCreateSecretKey(string keyPath)
        {
            try
            {
                if (File.Exists(keyPath))
                {
                    TryRestrictFilePermissions(keyPath);
                    var existing = File.ReadAllBytes(keyPath);
                    if (existing.Length >= 32)
                    {
                        return existing;
                    }
                }

                var fresh = RandomNumberGenerator.GetBytes(64);
                var tmpPath = keyPath + ".tmp";
                File.WriteAllBytes(tmpPath, fresh);
                TryRestrictFilePermissions(tmpPath);
                File.Move(tmpPath, keyPath, overwrite: true);
                TryRestrictFilePermissions(keyPath);
                return fresh;
            }
            catch
            {
                return RandomNumberGenerator.GetBytes(64);
            }
        }

        public static bool IsPasswordHashed(string? password)
        {
            return !string.IsNullOrEmpty(password) && password.StartsWith("PBKDF2$", StringComparison.Ordinal);
        }

        public static string HashPassword(string plainPassword)
        {
            if (string.IsNullOrEmpty(plainPassword))
            {
                throw new ArgumentException("A jelszó nem lehet üres.", nameof(plainPassword));
            }
            if (plainPassword.Length > MaxPasswordLength)
            {
                throw new ArgumentException($"A jelszó legfeljebb {MaxPasswordLength} karakter hosszú lehet.", nameof(plainPassword));
            }

            var salt = RandomNumberGenerator.GetBytes(SaltSize);
            var hash = Rfc2898DeriveBytes.Pbkdf2(
                plainPassword,
                salt,
                Pbkdf2Iterations,
                HashAlgorithmName.SHA256,
                HashSize);

            return $"PBKDF2${Pbkdf2Iterations}${Convert.ToBase64String(salt)}${Convert.ToBase64String(hash)}";
        }

        public static bool VerifyPassword(string? plainPassword, string? storedPassword, out bool needsRehash)
        {
            needsRehash = false;
            if (string.IsNullOrEmpty(plainPassword) ||
                plainPassword.Length > MaxPasswordLength ||
                string.IsNullOrEmpty(storedPassword))
            {
                return false;
            }

            if (IsPasswordHashed(storedPassword))
            {
                var parts = storedPassword.Split('$');
                if (parts.Length != 4 || !int.TryParse(parts[1], out int iterations) || iterations < 10_000 || iterations > 600_000)
                {
                    return false;
                }

                byte[] salt;
                byte[] expectedHash;
                try
                {
                    salt = Convert.FromBase64String(parts[2]);
                    expectedHash = Convert.FromBase64String(parts[3]);
                }
                catch
                {
                    return false;
                }

                if (salt.Length < 8 || salt.Length > 64 || expectedHash.Length < 16 || expectedHash.Length > 64)
                {
                    return false;
                }

                var actualHash = Rfc2898DeriveBytes.Pbkdf2(
                    plainPassword,
                    salt,
                    iterations,
                    HashAlgorithmName.SHA256,
                    expectedHash.Length);

                return CryptographicOperations.FixedTimeEquals(actualHash, expectedHash);
            }

            if (storedPassword.Length > MaxPasswordLength)
            {
                return false;
            }

            var plainBytes = Encoding.UTF8.GetBytes(plainPassword);
            var storedBytes = Encoding.UTF8.GetBytes(storedPassword);
            var match = CryptographicOperations.FixedTimeEquals(plainBytes, storedBytes);
            if (match)
            {
                needsRehash = true;
            }
            return match;
        }

        public static string NormalizeRole(string? role)
        {
            var upper = (role ?? string.Empty).Trim().ToUpperInvariant();
            if (upper == "ADMIN") return "ADMIN";
            if (upper == "JUDGE" || upper == "BIRO" || upper == "REFEREE") return "JUDGE";
            return "COACH";
        }

        public static string ExtractTokenFromRequest(HttpRequest request)
        {
            var auth = request.Headers["Authorization"].FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(auth)) return auth;
            var custom = request.Headers["X-Tatami-Token"].FirstOrDefault();
            return custom ?? string.Empty;
        }

        public static string GetClientIp(HttpContext context)
        {
            // ForwardedHeadersMiddleware biztonságosan beállítja a RemoteIpAddress-t kizárólag megbízható helyi proxy (127.0.0.1 / ::1) mögül.
            return context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        }

        public static VerifiedCaller GetVerifiedCaller(HttpContext context)
        {
            if (context.Items.TryGetValue(HttpContextCallerKey, out var obj) && obj is VerifiedCaller vc)
            {
                return vc;
            }
            return VerifiedCaller.Anonymous;
        }

        public static bool IsSuperAdmin(string? username)
        {
            return string.Equals((username ?? string.Empty).Trim(), "KoloMarki", StringComparison.OrdinalIgnoreCase);
        }

        public static string NormalizeApprovalStatus(string? status)
        {
            var upper = (status ?? string.Empty).Trim().ToUpperInvariant();
            if (upper == "PENDING") return "PENDING";
            if (upper == "REJECTED") return "REJECTED";
            return "APPROVED";
        }

        public static async Task EnsureUserSchemaColumnsAsync(AppDbContext db)
        {
            var alterStatements = new[]
            {
                "ALTER TABLE `Users` ADD COLUMN `ApprovalStatus` VARCHAR(32) NOT NULL DEFAULT 'APPROVED'",
                "ALTER TABLE `Users` ADD COLUMN `Email` VARCHAR(255) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `FullName` VARCHAR(255) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `Club` VARCHAR(255) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `Branchief` VARCHAR(255) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `Phone` VARCHAR(64) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `Country` VARCHAR(128) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `Degree` VARCHAR(64) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `IkoMembership` VARCHAR(128) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `RejectionReason` VARCHAR(512) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `RegisteredAt` VARCHAR(64) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `TwoFactorEnabled` TINYINT(1) NOT NULL DEFAULT 0",
                "ALTER TABLE `Users` ADD COLUMN `RecoveryCodesJson` VARCHAR(4096) NOT NULL DEFAULT ''",
                "ALTER TABLE `Users` ADD COLUMN `TotpSecret` VARCHAR(512) NOT NULL DEFAULT ''",
                @"CREATE TABLE IF NOT EXISTS `WebAuthnCredentials` (
                    `Id` INT NOT NULL AUTO_INCREMENT,
                    `UserId` INT NOT NULL,
                    `CredentialId` VARCHAR(512) NOT NULL,
                    `PublicKeySpki` VARCHAR(2048) NOT NULL,
                    `Algorithm` INT NOT NULL DEFAULT -7,
                    `SignCount` INT UNSIGNED NOT NULL DEFAULT 0,
                    `DeviceName` VARCHAR(128) NOT NULL DEFAULT '',
                    `Transports` VARCHAR(128) NOT NULL DEFAULT '',
                    `CreatedAt` VARCHAR(64) NOT NULL DEFAULT '',
                    `LastUsedAt` VARCHAR(64) NOT NULL DEFAULT '',
                    PRIMARY KEY (`Id`),
                    UNIQUE INDEX `IX_WebAuthnCredentials_CredentialId` (`CredentialId`),
                    INDEX `IX_WebAuthnCredentials_UserId` (`UserId`)
                )",
                "CREATE INDEX `IX_Users_Username` ON `Users` (`Username`)",
                "CREATE INDEX `IX_Users_Email` ON `Users` (`Email`)"
            };

            foreach (var sql in alterStatements)
            {
                try
                {
                    await db.Database.ExecuteSqlRawAsync(sql);
                }
                catch
                {
                    // Az oszlop vagy index már létezik az adatbázisban
                }
            }
        }

        public static async Task EnsureDefaultUsersAndHashesAsync(AppDbContext db, bool isDevelopment = false)
        {
            await EnsureUserSchemaColumnsAsync(db);

            var existingUsers = await db.Users.ToListAsync();
            bool changed = false;

            foreach (var u in existingUsers)
            {
                if (!string.IsNullOrEmpty(u.Password) && !IsPasswordHashed(u.Password))
                {
                    var trimmedPass = u.Password.Length > MaxPasswordLength ? u.Password.Substring(0, MaxPasswordLength) : u.Password;
                    u.Password = HashPassword(trimmedPass);
                    changed = true;
                }

                var normRole = NormalizeRole(u.Role);
                if (string.IsNullOrWhiteSpace(u.Role))
                {
                    u.Role = normRole;
                    changed = true;
                }

                if (string.IsNullOrWhiteSpace(u.ApprovalStatus))
                {
                    u.ApprovalStatus = "APPROVED";
                    changed = true;
                }

                // A főrendszergazda fiók nem zárható ki érvénytelen szerepkörrel vagy státusszal
                if (IsSuperAdmin(u.Username))
                {
                    if (u.Username != "KoloMarki") { u.Username = "KoloMarki"; changed = true; }
                    if (u.Role != "ADMIN") { u.Role = "ADMIN"; changed = true; }
                    if (u.ApprovalStatus != "APPROVED") { u.ApprovalStatus = "APPROVED"; changed = true; }
                }

                // Meglévő edzői fiókoknál biztosítjuk, hogy legyen egyértelmű egyesület (Club) a klubszintű elszigeteléshez
                if (NormalizeRole(u.Role) == "COACH" && string.IsNullOrWhiteSpace(u.Club))
                {
                    if (string.Equals(u.Username?.Trim(), "Balint.Tornai", StringComparison.OrdinalIgnoreCase))
                    {
                        u.Club = "Vácrátóti HSE";
                    }
                    else if (string.Equals(u.Username?.Trim(), "Edzo", StringComparison.OrdinalIgnoreCase))
                    {
                        u.Club = "Shobu HSE";
                    }
                    else
                    {
                        u.Club = (u.Username ?? "Egyesület").Trim();
                    }
                    changed = true;
                }
            }

            // Kizárólag teljesen üres adatbázis első indításakor hozunk létre kezdeti főadmin fiókot,
            // forráskódba égetett jelszavak nélkül (környezeti változóból vagy egyszeri véletlen fejlesztői jelszóval).
            if (existingUsers.Count == 0)
            {
                var bootstrapPassword = Environment.GetEnvironmentVariable("TATAMI_BOOTSTRAP_ADMIN_PASSWORD");
                if (!string.IsNullOrWhiteSpace(bootstrapPassword) && bootstrapPassword.Length <= MaxPasswordLength)
                {
                    db.Users.Add(new User
                    {
                        Username = "KoloMarki",
                        Password = HashPassword(bootstrapPassword),
                        Role = "ADMIN",
                        ApprovalStatus = "APPROVED",
                        FullName = "Főrendszergazda"
                    });
                    changed = true;
                }
                else if (isDevelopment)
                {
                    var generated = Convert.ToBase64String(RandomNumberGenerator.GetBytes(15))
                        .Replace('+', '!')
                        .Replace('/', '$');
                    db.Users.Add(new User
                    {
                        Username = "KoloMarki",
                        Password = HashPassword(generated),
                        Role = "ADMIN",
                        ApprovalStatus = "APPROVED",
                        FullName = "Főrendszergazda"
                    });
                    Console.WriteLine($"[FEJLESZTŐI ELSŐ INDÍTÁS] 'KoloMarki' fiók létrehozva egyszeri generált jelszóval: {generated}");
                    changed = true;
                }
            }

            if (changed)
            {
                await db.SaveChangesAsync();
            }
        }

        public string ComputeSecurityStamp(User user)
        {
            var material = $"{user.Id}|{user.Username?.Trim()}|{NormalizeRole(user.Role)}|{NormalizeApprovalStatus(user.ApprovalStatus)}|{user.Password}";
            var mac = HMACSHA256.HashData(_secretKey, Encoding.UTF8.GetBytes(material));
            return Base64UrlEncode(mac.AsSpan(0, 16).ToArray());
        }

        public string CreateToken(User user)
        {
            var payload = new
            {
                uid = user.Id,
                sub = user.Username,
                role = NormalizeRole(user.Role),
                stp = ComputeSecurityStamp(user),
                exp = DateTimeOffset.UtcNow.AddHours(TokenLifetimeHours).ToUnixTimeSeconds()
            };

            var payloadJson = JsonSerializer.Serialize(payload);
            var payloadB64 = Base64UrlEncode(Encoding.UTF8.GetBytes(payloadJson));
            var sigBytes = HMACSHA256.HashData(_secretKey, Encoding.UTF8.GetBytes(payloadB64));
            var sigB64 = Base64UrlEncode(sigBytes);
            return $"{payloadB64}.{sigB64}";
        }

        public (bool Valid, int UserId, string Username, string Role, string Stamp) ValidateTokenSignature(string? rawHeaderOrToken)
        {
            if (string.IsNullOrWhiteSpace(rawHeaderOrToken) || rawHeaderOrToken.Length > 2048)
            {
                return (false, 0, string.Empty, string.Empty, string.Empty);
            }

            var token = rawHeaderOrToken.Trim();
            if (token.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                token = token.Substring(7).Trim();
            }

            var dotIdx = token.IndexOf('.');
            if (dotIdx <= 0 || dotIdx >= token.Length - 1)
            {
                return (false, 0, string.Empty, string.Empty, string.Empty);
            }

            var payloadB64 = token.Substring(0, dotIdx);
            var sigB64 = token.Substring(dotIdx + 1);
            if (sigB64.Contains('.'))
            {
                return (false, 0, string.Empty, string.Empty, string.Empty);
            }

            byte[] providedSig;
            try
            {
                providedSig = Base64UrlDecode(sigB64);
            }
            catch
            {
                return (false, 0, string.Empty, string.Empty, string.Empty);
            }

            var expectedSig = HMACSHA256.HashData(_secretKey, Encoding.UTF8.GetBytes(payloadB64));
            if (!CryptographicOperations.FixedTimeEquals(providedSig, expectedSig))
            {
                return (false, 0, string.Empty, string.Empty, string.Empty);
            }

            try
            {
                var payloadBytes = Base64UrlDecode(payloadB64);
                using var doc = JsonDocument.Parse(payloadBytes);
                var root = doc.RootElement;

                if (!root.TryGetProperty("exp", out var expProp) || !expProp.TryGetInt64(out long exp))
                {
                    return (false, 0, string.Empty, string.Empty, string.Empty);
                }
                if (exp <= DateTimeOffset.UtcNow.ToUnixTimeSeconds())
                {
                    return (false, 0, string.Empty, string.Empty, string.Empty);
                }

                int uid = root.TryGetProperty("uid", out var uidProp) && uidProp.TryGetInt32(out int parsedUid) ? parsedUid : 0;
                string sub = root.TryGetProperty("sub", out var subProp) ? (subProp.GetString() ?? string.Empty) : string.Empty;
                string role = root.TryGetProperty("role", out var roleProp) ? NormalizeRole(roleProp.GetString()) : "COACH";
                string stp = root.TryGetProperty("stp", out var stpProp) ? (stpProp.GetString() ?? string.Empty) : string.Empty;
                if (string.IsNullOrWhiteSpace(sub))
                {
                    return (false, 0, string.Empty, string.Empty, string.Empty);
                }

                return (true, uid, sub, role, stp);
            }
            catch
            {
                return (false, 0, string.Empty, string.Empty, string.Empty);
            }
        }

        public async Task<VerifiedCaller> ValidateRequestAsync(HttpContext context, AppDbContext db)
        {
            if (context.Items.TryGetValue(HttpContextCallerKey, out var cached) && cached is VerifiedCaller existing)
            {
                return existing;
            }

            var rawToken = ExtractTokenFromRequest(context.Request);
            var parsed = ValidateTokenSignature(rawToken);
            if (!parsed.Valid)
            {
                context.Items[HttpContextCallerKey] = VerifiedCaller.Anonymous;
                return VerifiedCaller.Anonymous;
            }

            User? dbUser = null;
            if (parsed.UserId > 0)
            {
                dbUser = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == parsed.UserId);
            }
            if (dbUser == null)
            {
                dbUser = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Username == parsed.Username);
            }

            if (dbUser == null)
            {
                context.Items[HttpContextCallerKey] = VerifiedCaller.Anonymous;
                return VerifiedCaller.Anonymous;
            }

            var liveStatus = NormalizeApprovalStatus(dbUser.ApprovalStatus);
            var liveRole = NormalizeRole(dbUser.Role);
            if (liveStatus != "APPROVED")
            {
                context.Items[HttpContextCallerKey] = VerifiedCaller.Anonymous;
                return VerifiedCaller.Anonymous;
            }

            // Ha a jelszó, felhasználónév, szerepkör vagy jóváhagyási státusz megváltozott, a régi token azonnal érvényét veszti
            if (string.IsNullOrEmpty(parsed.Stamp))
            {
                context.Items[HttpContextCallerKey] = VerifiedCaller.Anonymous;
                return VerifiedCaller.Anonymous;
            }

            var expectedStamp = ComputeSecurityStamp(dbUser);
            var providedBytes = Encoding.UTF8.GetBytes(parsed.Stamp);
            var expectedBytes = Encoding.UTF8.GetBytes(expectedStamp);
            if (!CryptographicOperations.FixedTimeEquals(providedBytes, expectedBytes))
            {
                context.Items[HttpContextCallerKey] = VerifiedCaller.Anonymous;
                return VerifiedCaller.Anonymous;
            }

            var verified = new VerifiedCaller
            {
                Valid = true,
                UserId = dbUser.Id,
                Username = dbUser.Username,
                Role = liveRole,
                Club = (dbUser.Club ?? string.Empty).Trim(),
                ApprovalStatus = liveStatus
            };
            context.Items[HttpContextCallerKey] = verified;
            return verified;
        }

        public bool IsLockedOut(string ip, string? username, out int retrySeconds)
        {
            retrySeconds = 0;
            int ipWait = GetKeyLockoutSeconds($"ip:{ip}");
            int userWait = !string.IsNullOrWhiteSpace(username)
                ? GetKeyLockoutSeconds($"usr:{username.Trim()}")
                : 0;

            retrySeconds = Math.Max(ipWait, userWait);
            return retrySeconds > 0;
        }

        private int GetKeyLockoutSeconds(string key)
        {
            if (string.IsNullOrWhiteSpace(key)) return 0;
            if (_loginAttempts.TryGetValue(key, out var state))
            {
                lock (state)
                {
                    var now = DateTime.UtcNow;
                    if (state.LockedUntilUtc > now)
                    {
                        return Math.Max(1, (int)Math.Ceiling((state.LockedUntilUtc - now).TotalSeconds));
                    }
                }
            }
            return 0;
        }

        public void RecordFailure(string ip, string? username = null)
        {
            PruneLoginAttemptsIfNeeded();
            if (!string.IsNullOrWhiteSpace(ip))
            {
                RecordKeyFailure($"ip:{ip}");
            }
            if (!string.IsNullOrWhiteSpace(username) && username.Length <= 256)
            {
                RecordKeyFailure($"usr:{username.Trim()}");
            }
        }

        private void RecordKeyFailure(string key)
        {
            var now = DateTime.UtcNow;
            var state = _loginAttempts.GetOrAdd(key, _ => new LoginAttemptState { WindowStartUtc = now, LastSeenUtc = now });
            lock (state)
            {
                state.LastSeenUtc = now;
                if (now - state.WindowStartUtc > FailureWindow && state.LockedUntilUtc <= now)
                {
                    state.Count = 0;
                    state.WindowStartUtc = now;
                    state.LockedUntilUtc = DateTime.MinValue;
                }

                state.Count++;
                if (state.Count >= MaxFailedAttempts)
                {
                    state.LockedUntilUtc = now.Add(LockoutDuration);
                }
            }
        }

        public void ResetFailures(string ip, string? username = null)
        {
            if (!string.IsNullOrWhiteSpace(ip))
            {
                _loginAttempts.TryRemove($"ip:{ip}", out _);
            }
            if (!string.IsNullOrWhiteSpace(username))
            {
                _loginAttempts.TryRemove($"usr:{username.Trim()}", out _);
            }
        }

        public bool TryAcquireRegistrationSlot(string ip, out int retrySeconds)
        {
            retrySeconds = 0;
            if (string.IsNullOrWhiteSpace(ip)) return true;

            if (_registrationWindows.Count > MaxTrackedRateKeys)
            {
                var cutoff = DateTime.UtcNow - RegistrationWindow;
                foreach (var kv in _registrationWindows)
                {
                    if (kv.Value.WindowStartUtc < cutoff)
                    {
                        _registrationWindows.TryRemove(kv.Key, out _);
                    }
                }
                if (_registrationWindows.Count > MaxTrackedRateKeys)
                {
                    retrySeconds = 60;
                    return false;
                }
            }

            var now = DateTime.UtcNow;
            var state = _registrationWindows.GetOrAdd(ip, _ => new RateWindowState { WindowStartUtc = now });
            lock (state)
            {
                if (now - state.WindowStartUtc > RegistrationWindow)
                {
                    state.Count = 0;
                    state.WindowStartUtc = now;
                }

                if (state.Count >= MaxRegistrationsPerWindow)
                {
                    retrySeconds = Math.Max(1, (int)Math.Ceiling((state.WindowStartUtc.Add(RegistrationWindow) - now).TotalSeconds));
                    return false;
                }

                state.Count++;
                return true;
            }
        }

        private void PruneLoginAttemptsIfNeeded()
        {
            if (_loginAttempts.Count <= MaxTrackedRateKeys) return;
            var now = DateTime.UtcNow;
            foreach (var kv in _loginAttempts)
            {
                if (now - kv.Value.LastSeenUtc > FailureWindow && kv.Value.LockedUntilUtc <= now)
                {
                    _loginAttempts.TryRemove(kv.Key, out _);
                }
            }
        }

        private static string Base64UrlEncode(byte[] data)
        {
            return Convert.ToBase64String(data)
                .TrimEnd('=')
                .Replace('+', '-')
                .Replace('/', '_');
        }

        private static byte[] Base64UrlDecode(string input)
        {
            var s = input.Replace('-', '+').Replace('_', '/');
            switch (s.Length % 4)
            {
                case 2: s += "=="; break;
                case 3: s += "="; break;
            }
            return Convert.FromBase64String(s);
        }
    }
}
