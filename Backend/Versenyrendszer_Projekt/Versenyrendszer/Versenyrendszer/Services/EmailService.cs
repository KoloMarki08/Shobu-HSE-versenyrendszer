using System.Diagnostics;
using System.Net;
using System.Net.Mail;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Microsoft.AspNetCore.DataProtection;
using Versenyrendszer.Models;

namespace Versenyrendszer.Services
{
    public class EmailService
    {
        private const string EncryptedPrefix = "ENCv1:";
        private static readonly HashSet<int> AllowedExternalSmtpPorts = new() { 25, 465, 587, 2525 };

        private readonly string _settingsPath;
        private readonly object _fileLock = new();
        private readonly IDataProtector _protector;
        private readonly Channel<User> _pendingEmailQueue;

        public sealed class EmailSettingsDto
        {
            public string FromEmail { get; set; } = "info@tatamimaster.hu";
            public string FromName { get; set; } = "TatamiMaster Versenyrendszer";
            public string ReplyToEmail { get; set; } = string.Empty;
            public string SmtpHost { get; set; } = "127.0.0.1";
            public int SmtpPort { get; set; } = 25;
            public bool UseSsl { get; set; } = false;
            public string SmtpUsername { get; set; } = string.Empty;
            public string SmtpPassword { get; set; } = string.Empty;
            public string DefaultRejectionReason { get; set; } =
                "Az IKO versenyrendszerben megrendezett versenyekre más szervezethez (pl. Shinkyokushin) tartozó csapatok és egyesületek nem nevezhetnek.";
        }

        public EmailService(IWebHostEnvironment env, IDataProtectionProvider dataProtectionProvider)
        {
            var appDataDir = Path.Combine(env.ContentRootPath, "App_Data");
            Directory.CreateDirectory(appDataDir);
            AuthService.TryRestrictDirectoryPermissions(appDataDir);
            _settingsPath = Path.Combine(appDataDir, "email_settings.json");
            _protector = dataProtectionProvider.CreateProtector("TatamiMaster.EmailSettings.SmtpPassword.v1");

            _pendingEmailQueue = Channel.CreateBounded<User>(new BoundedChannelOptions(128)
            {
                FullMode = BoundedChannelFullMode.DropWrite,
                SingleReader = true,
                SingleWriter = false
            });

            _ = Task.Run(ProcessPendingEmailQueueAsync);
        }

        private async Task ProcessPendingEmailQueueAsync()
        {
            await foreach (var user in _pendingEmailQueue.Reader.ReadAllAsync())
            {
                try
                {
                    await SendRegistrationPendingEmailAsync(user);
                }
                catch (Exception ex)
                {
                    Console.WriteLine($"[EMAIL HÁTTÉRSOR FIGYELMEZTETÉS]: {ex.Message}");
                }
            }
        }

        public void EnqueueRegistrationPendingEmail(User user)
        {
            _pendingEmailQueue.Writer.TryWrite(user);
        }

        private string DecryptPasswordIfNeeded(string? raw)
        {
            if (string.IsNullOrEmpty(raw)) return string.Empty;
            if (!raw.StartsWith(EncryptedPrefix, StringComparison.Ordinal))
            {
                return raw;
            }
            try
            {
                return _protector.Unprotect(raw.Substring(EncryptedPrefix.Length));
            }
            catch
            {
                return string.Empty;
            }
        }

        private string EncryptPassword(string? plain)
        {
            if (string.IsNullOrEmpty(plain)) return string.Empty;
            return EncryptedPrefix + _protector.Protect(plain);
        }

        public EmailSettingsDto GetSettings(bool maskPassword = false)
        {
            EmailSettingsDto settings;
            lock (_fileLock)
            {
                try
                {
                    if (File.Exists(_settingsPath))
                    {
                        AuthService.TryRestrictFilePermissions(_settingsPath);
                        var json = File.ReadAllText(_settingsPath, Encoding.UTF8);
                        settings = JsonSerializer.Deserialize<EmailSettingsDto>(json) ?? new EmailSettingsDto();
                    }
                    else
                    {
                        settings = new EmailSettingsDto();
                    }
                }
                catch
                {
                    settings = new EmailSettingsDto();
                }
            }

            settings.SmtpPassword = DecryptPasswordIfNeeded(settings.SmtpPassword);

            if (!IsLikelyEmail(settings.FromEmail)) settings.FromEmail = "info@tatamimaster.hu";
            settings.FromName = SanitizeHeaderText(string.IsNullOrWhiteSpace(settings.FromName) ? "TatamiMaster Versenyrendszer" : settings.FromName);
            if (string.IsNullOrWhiteSpace(settings.SmtpHost)) settings.SmtpHost = "127.0.0.1";
            if (settings.SmtpPort <= 0) settings.SmtpPort = 25;
            if (string.IsNullOrWhiteSpace(settings.DefaultRejectionReason))
            {
                settings.DefaultRejectionReason =
                    "Az IKO versenyrendszerben megrendezett versenyekre más szervezethez (pl. Shinkyokushin) tartozó csapatok és egyesületek nem nevezhetnek.";
            }

            if (maskPassword && !string.IsNullOrEmpty(settings.SmtpPassword))
            {
                settings.SmtpPassword = "********";
            }

            return settings;
        }

        public EmailSettingsDto SaveSettings(EmailSettingsDto incoming)
        {
            var (_, _, saved) = TrySaveSettings(incoming);
            return saved ?? GetSettings(maskPassword: true);
        }

        public (bool Ok, string Error, EmailSettingsDto? Saved) TrySaveSettings(EmailSettingsDto incoming)
        {
            var current = GetSettings(maskPassword: false);
            var candidateFrom = string.IsNullOrWhiteSpace(incoming.FromEmail) ? "info@tatamimaster.hu" : incoming.FromEmail.Trim();
            if (!IsLikelyEmail(candidateFrom))
            {
                return (false, "A feladó e-mail cím (FromEmail) formátuma érvénytelen!", null);
            }

            var candidateReplyTo = (incoming.ReplyToEmail ?? string.Empty).Trim();
            if (!string.IsNullOrEmpty(candidateReplyTo) && !IsLikelyEmail(candidateReplyTo))
            {
                return (false, "A válasz e-mail cím (ReplyToEmail) formátuma érvénytelen!", null);
            }

            var candidateHost = string.IsNullOrWhiteSpace(incoming.SmtpHost) ? "127.0.0.1" : SanitizeHeaderText(incoming.SmtpHost.Trim());
            int candidatePort = incoming.SmtpPort > 0 ? incoming.SmtpPort : 25;

            bool isLocalDirect = IsLocalOrDirectHost(candidateHost);
            if (!isLocalDirect)
            {
                if (!AllowedExternalSmtpPorts.Contains(candidatePort))
                {
                    return (false, "Külső SMTP szervernél csak szabványos levelező port (25, 465, 587, 2525) adható meg!", null);
                }
                if (IsPrivateOrLoopbackHostLiteral(candidateHost))
                {
                    return (false, "Külső SMTP kiszolgálóként belső hálózati IP-cím nem adható meg!", null);
                }
            }

            current.FromEmail = candidateFrom;
            current.FromName = SanitizeHeaderText(string.IsNullOrWhiteSpace(incoming.FromName) ? "TatamiMaster Versenyrendszer" : incoming.FromName.Trim());
            current.ReplyToEmail = candidateReplyTo;
            current.SmtpHost = candidateHost;
            current.SmtpPort = candidatePort;
            current.UseSsl = incoming.UseSsl;
            current.SmtpUsername = SanitizeHeaderText((incoming.SmtpUsername ?? string.Empty).Trim());

            if (incoming.SmtpPassword != null && incoming.SmtpPassword != "********")
            {
                current.SmtpPassword = incoming.SmtpPassword;
            }

            if (!string.IsNullOrWhiteSpace(incoming.DefaultRejectionReason))
            {
                current.DefaultRejectionReason = incoming.DefaultRejectionReason.Trim();
            }

            var persisted = new EmailSettingsDto
            {
                FromEmail = current.FromEmail,
                FromName = current.FromName,
                ReplyToEmail = current.ReplyToEmail,
                SmtpHost = current.SmtpHost,
                SmtpPort = current.SmtpPort,
                UseSsl = current.UseSsl,
                SmtpUsername = current.SmtpUsername,
                SmtpPassword = EncryptPassword(current.SmtpPassword),
                DefaultRejectionReason = current.DefaultRejectionReason
            };

            lock (_fileLock)
            {
                var json = JsonSerializer.Serialize(persisted, new JsonSerializerOptions { WriteIndented = true });
                File.WriteAllText(_settingsPath, json, Encoding.UTF8);
                AuthService.TryRestrictFilePermissions(_settingsPath);
            }

            return (true, string.Empty, GetSettings(maskPassword: true));
        }

        private static bool IsLocalOrDirectHost(string host) =>
            string.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(host, "DIRECT", StringComparison.OrdinalIgnoreCase);

        private static bool IsPrivateOrLoopbackAddress(IPAddress ip)
        {
            if (ip.IsIPv4MappedToIPv6)
            {
                ip = ip.MapToIPv4();
            }

            if (IPAddress.IsLoopback(ip) ||
                ip.Equals(IPAddress.Any) ||
                ip.Equals(IPAddress.IPv6Any) ||
                ip.Equals(IPAddress.IPv6None) ||
                ip.IsIPv6LinkLocal ||
                ip.IsIPv6SiteLocal ||
                ip.IsIPv6Multicast ||
                ip.IsIPv6Teredo)
            {
                return true;
            }

            if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                var b6 = ip.GetAddressBytes();
                // Unique Local IPv6 (fc00::/7)
                if ((b6[0] & 0xFE) == 0xFC) return true;
                // IPv4-compatible / reserved ::/96
                if (b6.Take(12).All(x => x == 0)) return true;
                return false;
            }

            if (ip.AddressFamily == AddressFamily.InterNetwork)
            {
                var b = ip.GetAddressBytes();
                if (b[0] == 0 || b[0] == 10 || b[0] == 127) return true;
                if (b[0] == 100 && b[1] >= 64 && b[1] <= 127) return true; // CGNAT 100.64.0.0/10
                if (b[0] == 169 && b[1] == 254) return true;
                if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
                if (b[0] == 192 && b[1] == 0 && b[2] == 0) return true;
                if (b[0] == 192 && b[1] == 168) return true;
                if (b[0] == 198 && (b[1] == 18 || b[1] == 19)) return true;
                if (b[0] >= 224) return true;
            }
            return false;
        }

        private static bool IsPrivateOrLoopbackHostLiteral(string host)
        {
            return IPAddress.TryParse(host, out var ip) && IsPrivateOrLoopbackAddress(ip);
        }

        public static string SanitizeHeaderText(string? value)
        {
            if (string.IsNullOrEmpty(value)) return string.Empty;
            var sb = new StringBuilder(value.Length);
            foreach (var ch in value)
            {
                if (!char.IsControl(ch))
                {
                    sb.Append(ch);
                }
            }
            return sb.ToString().Trim();
        }

        public static bool IsLikelyEmail(string? text)
        {
            if (string.IsNullOrWhiteSpace(text) || text.Length > 254) return false;
            var t = text.Trim();

            // Szigorú CRLF, vezérlőkarakter, szóköz és MIME fejléc-elválasztó tiltás
            foreach (var c in t)
            {
                if (char.IsControl(c) || char.IsWhiteSpace(c) || c == '<' || c == '>' || c == '"' || c == '\'' || c == ';' || c == ',')
                {
                    return false;
                }
            }

            var at = t.IndexOf('@');
            if (at <= 0 || at != t.LastIndexOf('@') || at >= t.Length - 3) return false;

            var domain = t.Substring(at + 1);
            var dot = domain.LastIndexOf('.');
            if (dot <= 0 || dot >= domain.Length - 1 || domain.StartsWith('.') || domain.Contains("..")) return false;

            if (!MailAddress.TryCreate(t, out var parsed) || !string.Equals(parsed.Address, t, StringComparison.Ordinal))
            {
                return false;
            }

            return true;
        }

        public static string ResolveRecipientEmail(User user)
        {
            if (IsLikelyEmail(user.Email)) return user.Email.Trim();
            if (IsLikelyEmail(user.Username)) return user.Username.Trim();
            return string.Empty;
        }

        public async Task<(bool Sent, string Message)> SendRegistrationPendingEmailAsync(User user)
        {
            var toEmail = ResolveRecipientEmail(user);
            if (string.IsNullOrEmpty(toEmail))
            {
                return (false, "A felhasználóhoz nem tartozik érvényes e-mail cím.");
            }

            var displayName = string.IsNullOrWhiteSpace(user.FullName) ? user.Username : user.FullName;
            var clubInfo = string.IsNullOrWhiteSpace(user.Club) ? "" : $" ({WebUtility.HtmlEncode(user.Club)})";
            var subject = "TatamiMaster - Köszönjük a regisztrációdat (Elbírálás alatt)";

            var bodyHtml = BuildEmailLayoutHtml(
                badgeText: "REGISZTRÁCIÓ ELBÍRÁLÁS ALATT",
                badgeBg: "#52525B",
                title: "Köszönjük a regisztrációdat!",
                greeting: $"Kedves <strong>{WebUtility.HtmlEncode(displayName)}</strong>{clubInfo}!",
                paragraphs: new[]
                {
                    "Köszönjük a regisztrációdat a <strong>TatamiMaster</strong> hivatalos IKO versenyrendszerben.",
                    "A regisztrációd jelenleg <strong>szervezői / főbírói elbírálás alatt áll</strong> (IKO tagság és egyesületi jogosultság ellenőrzése).",
                    "Amint az elbírálás megtörtént és engedélyeztük a fiókodat, egy újabb automatikus e-mailben értesítünk. A megerősítő e-mail megérkezése után tudsz majd bejelentkezni és nevezni a versenyekre."
                },
                ctaText: "Versenyek megtekintése (Nézői felület)",
                ctaUrl: "https://tatamimaster.hu/views/audience.html"
            );

            return await SendEmailInternalAsync(toEmail, subject, bodyHtml);
        }

        public async Task<(bool Sent, string Message)> SendRegistrationApprovedEmailAsync(User user)
        {
            var toEmail = ResolveRecipientEmail(user);
            if (string.IsNullOrEmpty(toEmail))
            {
                return (false, "A felhasználóhoz nem tartozik érvényes e-mail cím.");
            }

            var displayName = string.IsNullOrWhiteSpace(user.FullName) ? user.Username : user.FullName;
            var clubInfo = string.IsNullOrWhiteSpace(user.Club) ? "" : $" ({WebUtility.HtmlEncode(user.Club)})";
            var subject = "TatamiMaster - Regisztráció folyamata megerősített és engedélyezett";

            var bodyHtml = BuildEmailLayoutHtml(
                badgeText: "REGISZTRÁCIÓ ENGEDÉLYEZVE (IKO)",
                badgeBg: "#18181B",
                title: "A regisztrációd folyamata megerősített és engedélyezett!",
                greeting: $"Kedves <strong>{WebUtility.HtmlEncode(displayName)}</strong>{clubInfo}!",
                paragraphs: new[]
                {
                    "Örömmel értesítünk, hogy a szervezőség <strong>elfogadta és engedélyezte az edzői regisztrációdat</strong> a TatamiMaster rendszerben!",
                    $"Mostantól teljes jogosultsággal bejelentkezhetsz a regisztrált e-mail címeddel (<strong>{WebUtility.HtmlEncode(toEmail)}</strong>), és <strong>nevezhetsz, illetve jelentkezhetsz a meghirdetett IKO versenyre / versenyekre</strong>.",
                    "Az alábbi gombra kattintva azonnal beléphetsz az edzői nevezési felületre:"
                },
                ctaText: "Bejelentkezés és Nevezés Leadása",
                ctaUrl: "https://tatamimaster.hu/?login=1"
            );

            return await SendEmailInternalAsync(toEmail, subject, bodyHtml);
        }

        public async Task<(bool Sent, string Message)> SendRegistrationRejectedEmailAsync(User user, string? customReason = null)
        {
            var toEmail = ResolveRecipientEmail(user);
            if (string.IsNullOrEmpty(toEmail))
            {
                return (false, "A felhasználóhoz nem tartozik érvényes e-mail cím.");
            }

            var settings = GetSettings(maskPassword: false);
            var reason = string.IsNullOrWhiteSpace(customReason)
                ? (string.IsNullOrWhiteSpace(user.RejectionReason) ? settings.DefaultRejectionReason : user.RejectionReason)
                : customReason.Trim();

            var displayName = string.IsNullOrWhiteSpace(user.FullName) ? user.Username : user.FullName;
            var clubInfo = string.IsNullOrWhiteSpace(user.Club) ? "" : $" ({WebUtility.HtmlEncode(user.Club)})";
            var subject = "TatamiMaster - Értesítés regisztráció elbírálásáról";

            var bodyHtml = BuildEmailLayoutHtml(
                badgeText: "REGISZTRÁCIÓ ELUTASÍTVA",
                badgeBg: "#990000",
                title: "Értesítés az edzői regisztráció elbírálásáról",
                greeting: $"Kedves <strong>{WebUtility.HtmlEncode(displayName)}</strong>{clubInfo}!",
                paragraphs: new[]
                {
                    "Köszönjük megkeresésedet és regisztrációs kérelmedet a TatamiMaster versenyrendszerben.",
                    "Sajnálattal értesítünk, hogy a regisztrációdat a szervezőségnek nem áll módjában engedélyezni az alábbi okból:",
                    $"<div style=\"background:#FAF5F5;border-left:4px solid #990000;padding:12px 14px;border-radius:6px;color:#18181B;font-weight:600;\">{WebUtility.HtmlEncode(reason)}</div>",
                    "A nyilvános ágrajzok, mérkőzés-menetrendek és élő eredmények továbbra is szabadon megtekinthetők a nézői felületen. Megértésedet köszönjük!"
                },
                ctaText: "Nyilvános Nézői Felület Megtekintése",
                ctaUrl: "https://tatamimaster.hu/views/audience.html"
            );

            return await SendEmailInternalAsync(toEmail, subject, bodyHtml);
        }

        public async Task<(bool Sent, string Message)> SendTestEmailAsync(string toEmail)
        {
            if (!IsLikelyEmail(toEmail))
            {
                return (false, "Adj meg egy érvényes címzett e-mail címet a teszteléshez!");
            }

            var settings = GetSettings(maskPassword: false);
            var subject = "TatamiMaster - Teszt E-mail (" + settings.FromEmail + ")";
            var bodyHtml = BuildEmailLayoutHtml(
                badgeText: "TESZT E-MAIL SIKERES",
                badgeBg: "#18181B",
                title: "A TatamiMaster automatikus e-mail küldő rendszere működik!",
                greeting: "Kedves Adminisztrátor!",
                paragraphs: new[]
                {
                    $"Ez egy automatikus teszt üzenet a <strong>{WebUtility.HtmlEncode(settings.FromName)} &lt;{WebUtility.HtmlEncode(settings.FromEmail)}&gt;</strong> címről.",
                    "Az edzői regisztrációk beérkezésekor, jóváhagyásakor és elutasításakor a rendszer ugyanezen a csatornán keresztül küldi ki a hivatalos értesítő leveleket."
                },
                ctaText: "Megnyitás: tatamimaster.hu",
                ctaUrl: "https://tatamimaster.hu"
            );

            return await SendEmailInternalAsync(toEmail.Trim(), subject, bodyHtml);
        }

        private static string BuildEmailLayoutHtml(
            string badgeText,
            string badgeBg,
            string title,
            string greeting,
            IEnumerable<string> paragraphs,
            string ctaText,
            string ctaUrl)
        {
            var sb = new StringBuilder();
            sb.Append("<!DOCTYPE html><html lang=\"hu\"><head><meta charset=\"UTF-8\"></head>");
            sb.Append("<body style=\"margin:0;padding:24px;background-color:#F3F0EA;font-family:'Segoe UI',Arial,sans-serif;color:#18181B;\">");
            sb.Append("<div style=\"max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E4E0D7;border-radius:12px;overflow:hidden;box-shadow:0 6px 20px rgba(24,24,27,0.06);\">");

            sb.Append("<div style=\"background:#18181B;color:#FAF8F5;padding:20px 26px;border-bottom:3px solid #990000;\">");
            sb.Append("<div style=\"font-size:18px;font-weight:900;letter-spacing:0.6px;\">TATAMI MASTER&#8482; <span style=\"color:#FCA5A5;font-weight:700;font-size:14px;margin-left:6px;\">IKO VERSENYRENDSZER</span></div>");
            sb.Append("</div>");

            sb.Append("<div style=\"padding:26px;\">");
            sb.Append($"<div style=\"display:inline-block;background:{badgeBg};color:#FAF8F5;padding:4px 10px;border-radius:5px;font-size:11px;font-weight:800;letter-spacing:0.5px;margin-bottom:14px;\">{WebUtility.HtmlEncode(badgeText)}</div>");
            sb.Append($"<h2 style=\"margin:0 0 16px 0;font-size:20px;color:#18181B;\">{WebUtility.HtmlEncode(title)}</h2>");
            sb.Append($"<p style=\"font-size:15px;line-height:1.55;margin:0 0 14px 0;\">{greeting}</p>");

            foreach (var p in paragraphs)
            {
                sb.Append($"<p style=\"font-size:14.5px;line-height:1.6;color:#27272A;margin:0 0 14px 0;\">{p}</p>");
            }

            if (!string.IsNullOrWhiteSpace(ctaText) && !string.IsNullOrWhiteSpace(ctaUrl))
            {
                sb.Append("<div style=\"margin:24px 0 18px 0;\">");
                sb.Append($"<a href=\"{ctaUrl}\" style=\"display:inline-block;background:#18181B;color:#FAF8F5;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:800;font-size:14px;\">{WebUtility.HtmlEncode(ctaText)}</a>");
                sb.Append("</div>");
            }

            sb.Append("<hr style=\"border:none;border-top:1px solid #E4E0D7;margin:22px 0 14px 0;\">");
            sb.Append("<div style=\"font-size:12.5px;color:#71717A;line-height:1.5;\">");
            sb.Append("Üdvözlettel,<br><strong style=\"color:#18181B;\">TatamiMaster Versenyrendszer Szervezőség</strong><br>");
            sb.Append("<a href=\"https://tatamimaster.hu\" style=\"color:#990000;text-decoration:none;\">https://tatamimaster.hu</a>");
            sb.Append("</div>");
            sb.Append("<div style=\"margin-top:14px;padding:10px 12px;background:#FAF8F5;border:1px solid #E4E0D7;border-radius:6px;font-size:11.5px;color:#52525B;font-style:italic;\">");
            sb.Append("Ez egy automatikus üzenet, kérjük, ne válaszolj erre a levélre!");
            sb.Append("</div>");
            sb.Append("</div></div></body></html>");
            return sb.ToString();
        }

        private async Task<(bool Sent, string Message)> SendEmailInternalAsync(string toEmail, string subject, string htmlBody)
        {
            if (!IsLikelyEmail(toEmail))
            {
                return (false, "Érvénytelen címzett e-mail cím.");
            }

            var cleanTo = toEmail.Trim();
            var cleanSubject = SanitizeHeaderText(subject);
            var settings = GetSettings(maskPassword: false);
            bool isLocalOrDirect = IsLocalOrDirectHost(settings.SmtpHost);

            if (isLocalOrDirect && string.IsNullOrWhiteSpace(settings.SmtpUsername))
            {
                // 1. Elsődlegesen a helyi Postfix SMTP démonon (fix 127.0.0.1:25) keresztül kézbesítünk (OpenDKIM milterrel)
                var localTcpRes = await TrySendViaLocalPostfixTcpAsync(settings, cleanTo, cleanSubject, htmlBody);
                if (localTcpRes.Sent)
                {
                    return localTcpRes;
                }

                // 2. Másodlagosan a helyi Postfix sendmail binárison (/usr/sbin/sendmail explicit címzettel, -t nélkül!)
                if (File.Exists("/usr/sbin/sendmail"))
                {
                    var sendmailRes = await TrySendViaLocalSendmailAsync(settings, cleanTo, cleanSubject, htmlBody);
                    if (sendmailRes.Sent)
                    {
                        return sendmailRes;
                    }
                }

                // 3. Végső tartalék: Direct-to-MX valódi X.509 tanúsítvány-ellenőrzéssel
                return await TrySendDirectToMxAsync(settings, cleanTo, cleanSubject, htmlBody);
            }

            // 3. Külső hitelesített SMTP szerver SSRF-védelemmel (IPv4/IPv6 szűrés + közvetlen IP csatlakozás DNS-rebinding TOCTOU nélkül)
            try
            {
                if (!AllowedExternalSmtpPorts.Contains(settings.SmtpPort))
                {
                    return (false, "Nem engedélyezett külső SMTP port.");
                }

                IPAddress[] resolvedIps;
                if (IPAddress.TryParse(settings.SmtpHost.Trim(), out var literalIp))
                {
                    resolvedIps = new[] { literalIp };
                }
                else
                {
                    resolvedIps = await Dns.GetHostAddressesAsync(settings.SmtpHost);
                }

                var allowedIps = resolvedIps
                    .Where(ip => !IsPrivateOrLoopbackAddress(ip))
                    .Select(ip => ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip)
                    .ToArray();

                if (resolvedIps.Length == 0 || allowedIps.Length == 0 || resolvedIps.Any(IsPrivateOrLoopbackAddress))
                {
                    return (false, "Külső SMTP kiszolgáló nem mutathat belső hálózati címre.");
                }

                var targetIp = allowedIps[0];
                var mimePayload = BuildMimeMessage(settings, cleanTo, cleanSubject, htmlBody);

                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(9));
                using var tcp = new TcpClient(targetIp.AddressFamily);
                await tcp.ConnectAsync(targetIp, settings.SmtpPort, cts.Token);

                Stream activeStream = tcp.GetStream();
                if (settings.UseSsl && settings.SmtpPort == 465)
                {
                    var implicitTls = new SslStream(activeStream, leaveInnerStreamOpen: false);
                    await implicitTls.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
                    {
                        TargetHost = settings.SmtpHost
                    }, cts.Token);
                    activeStream = implicitTls;
                }

                var reader = new StreamReader(activeStream, Encoding.ASCII, false, 1024, leaveOpen: true);
                var writer = new StreamWriter(activeStream, Encoding.ASCII, 1024, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true };

                var greeting = await ReadSmtpResponseAsync(reader, cts.Token);
                if (greeting.Code != 220)
                {
                    return (false, "Az e-mail küldés nem sikerült.");
                }

                await writer.WriteLineAsync("EHLO mail.tatamimaster.hu");
                var ehlo = await ReadSmtpResponseAsync(reader, cts.Token);
                if (ehlo.Code != 250)
                {
                    return (false, "Az e-mail küldés nem sikerült.");
                }

                if (settings.UseSsl && settings.SmtpPort != 465)
                {
                    if (!ehlo.FullText.Contains("STARTTLS", StringComparison.OrdinalIgnoreCase))
                    {
                        return (false, "Az e-mail küldés nem sikerült.");
                    }
                    await writer.WriteLineAsync("STARTTLS");
                    var tlsResp = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (tlsResp.Code != 220)
                    {
                        return (false, "Az e-mail küldés nem sikerült.");
                    }

                    var startTlsStream = new SslStream(activeStream, leaveInnerStreamOpen: false);
                    await startTlsStream.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
                    {
                        TargetHost = settings.SmtpHost
                    }, cts.Token);

                    activeStream = startTlsStream;
                    reader = new StreamReader(activeStream, Encoding.ASCII, false, 1024, leaveOpen: true);
                    writer = new StreamWriter(activeStream, Encoding.ASCII, 1024, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true };

                    await writer.WriteLineAsync("EHLO mail.tatamimaster.hu");
                    ehlo = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (ehlo.Code != 250)
                    {
                        return (false, "Az e-mail küldés nem sikerült.");
                    }
                }

                if (!string.IsNullOrWhiteSpace(settings.SmtpUsername) && !string.IsNullOrEmpty(settings.SmtpPassword))
                {
                    await writer.WriteLineAsync("AUTH LOGIN");
                    var authPrompt = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (authPrompt.Code != 334)
                    {
                        return (false, "Az e-mail küldés nem sikerült.");
                    }

                    await writer.WriteLineAsync(Convert.ToBase64String(Encoding.UTF8.GetBytes(settings.SmtpUsername)));
                    var passPrompt = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (passPrompt.Code != 334)
                    {
                        return (false, "Az e-mail küldés nem sikerült.");
                    }

                    await writer.WriteLineAsync(Convert.ToBase64String(Encoding.UTF8.GetBytes(settings.SmtpPassword)));
                    var authRes = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (authRes.Code != 235)
                    {
                        return (false, "Az e-mail küldés nem sikerült.");
                    }
                }

                await writer.WriteLineAsync($"MAIL FROM:<{settings.FromEmail}>");
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 250)
                {
                    return (false, "Az e-mail küldés nem sikerült.");
                }

                await writer.WriteLineAsync($"RCPT TO:<{cleanTo}>");
                var rcptResp = await ReadSmtpResponseAsync(reader, cts.Token);
                if (rcptResp.Code != 250 && rcptResp.Code != 251)
                {
                    return (false, "Az e-mail küldés nem sikerült.");
                }

                await writer.WriteLineAsync("DATA");
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 354)
                {
                    return (false, "Az e-mail küldés nem sikerült.");
                }

                await writer.WriteAsync(mimePayload + ".\r\n");
                await writer.FlushAsync();
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 250)
                {
                    return (false, "Az e-mail küldés nem sikerült.");
                }

                try { await writer.WriteLineAsync("QUIT"); } catch { }
                Console.WriteLine($"[EMAIL ELKÜLDVE - SMTP ({targetIp})]: {settings.FromEmail} -> {cleanTo} ({cleanSubject})");
                return (true, "E-mail sikeresen elküldve.");
            }
            catch (Exception ex)
            {
                var detail = ex.InnerException != null ? $"{ex.Message} ({ex.InnerException.Message})" : ex.Message;
                Console.WriteLine($"[EMAIL KÜLDÉSI FIGYELMEZTETÉS - {cleanTo}]: {detail}");
                return (false, "Az e-mail küldés nem sikerült.");
            }
        }

        private static string HtmlToPlainText(string html)
        {
            if (string.IsNullOrWhiteSpace(html)) return string.Empty;
            var text = Regex.Replace(html, @"<head[\s\S]*?</head>", string.Empty, RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"<style[\s\S]*?</style>", string.Empty, RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"<a\s+[^>]*href=[""']([^""']+)[""'][^>]*>([\s\S]*?)</a>", "$2 ($1)", RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"<(br|hr)\s*/?>", "\n", RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"</(p|div|h1|h2|h3|tr|li)>", "\n\n", RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"<[^>]+>", string.Empty);
            text = WebUtility.HtmlDecode(text);
            var lines = text
                .Replace("\r\n", "\n")
                .Split('\n')
                .Select(l => l.Trim());
            var collapsed = Regex.Replace(string.Join("\n", lines), @"\n{3,}", "\n\n").Trim();
            return collapsed;
        }

        private static string EncodeMimeHeaderDisplayName(string displayName)
        {
            var clean = SanitizeHeaderText(displayName).Trim();
            if (string.IsNullOrEmpty(clean)) return "TatamiMaster";
            bool isPureSafeAscii = clean.All(c =>
                (c >= 'A' && c <= 'Z') ||
                (c >= 'a' && c <= 'z') ||
                (c >= '0' && c <= '9') ||
                c == ' ' || c == '-' || c == '_');
            if (isPureSafeAscii)
            {
                return clean;
            }
            return $"=?UTF-8?B?{Convert.ToBase64String(Encoding.UTF8.GetBytes(clean))}?=";
        }

        private static string EncodeMimeHeaderSubject(string subject)
        {
            var clean = SanitizeHeaderText(subject).Trim();
            if (clean.All(c => c >= 32 && c <= 126))
            {
                return clean;
            }
            return $"=?UTF-8?B?{Convert.ToBase64String(Encoding.UTF8.GetBytes(clean))}?=";
        }

        private static string BuildMimeMessage(EmailSettingsDto settings, string toEmail, string subject, string htmlBody)
        {
            if (!IsLikelyEmail(toEmail) || !IsLikelyEmail(settings.FromEmail))
            {
                throw new ArgumentException("Érvénytelen e-mail fejléc-cím.");
            }

            var fromHeaderName = EncodeMimeHeaderDisplayName(settings.FromName);
            var subjectHeader = EncodeMimeHeaderSubject(subject);
            var plainText = HtmlToPlainText(htmlBody);
            var plainB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(plainText), Base64FormattingOptions.InsertLineBreaks)
                .Replace("\r\n", "\n").Replace("\n", "\r\n");
            var htmlB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(htmlBody), Base64FormattingOptions.InsertLineBreaks)
                .Replace("\r\n", "\n").Replace("\n", "\r\n");
            var boundary = $"tm_alt_{Guid.NewGuid():N}";

            var mime = new StringBuilder();
            mime.Append($"From: {fromHeaderName} <{settings.FromEmail.Trim()}>\r\n");
            mime.Append($"To: <{toEmail.Trim()}>\r\n");
            if (IsLikelyEmail(settings.ReplyToEmail) &&
                !string.Equals(settings.ReplyToEmail.Trim(), settings.FromEmail.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                mime.Append($"Reply-To: <{settings.ReplyToEmail.Trim()}>\r\n");
            }
            mime.Append($"Subject: {subjectHeader}\r\n");
            mime.Append($"Date: {DateTimeOffset.UtcNow:R}\r\n");
            mime.Append($"Message-ID: <{Guid.NewGuid():N}@mail.tatamimaster.hu>\r\n");
            mime.Append("MIME-Version: 1.0\r\n");
            mime.Append($"Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n");
            mime.Append("\r\n");
            mime.Append($"--{boundary}\r\n");
            mime.Append("Content-Type: text/plain; charset=UTF-8\r\n");
            mime.Append("Content-Transfer-Encoding: base64\r\n");
            mime.Append("\r\n");
            mime.Append(plainB64);
            mime.Append("\r\n");
            mime.Append($"--{boundary}\r\n");
            mime.Append("Content-Type: text/html; charset=UTF-8\r\n");
            mime.Append("Content-Transfer-Encoding: base64\r\n");
            mime.Append("\r\n");
            mime.Append(htmlB64);
            mime.Append("\r\n");
            mime.Append($"--{boundary}--\r\n");
            return mime.ToString();
        }

        private static async Task<(bool Sent, string Message)> TrySendViaLocalPostfixTcpAsync(
            EmailSettingsDto settings,
            string toEmail,
            string subject,
            string htmlBody)
        {
            try
            {
                if (!IsLikelyEmail(toEmail) || !IsLikelyEmail(settings.FromEmail))
                {
                    return (false, "Érvénytelen e-mail cím.");
                }

                var mimePayload = BuildMimeMessage(settings, toEmail, subject, htmlBody);
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                using var tcp = new TcpClient(AddressFamily.InterNetwork);
                await tcp.ConnectAsync(IPAddress.Loopback, 25, cts.Token);

                using var stream = tcp.GetStream();
                using var reader = new StreamReader(stream, Encoding.ASCII, false, 1024, leaveOpen: true);
                using var writer = new StreamWriter(stream, Encoding.ASCII, 1024, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true };

                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 220) return (false, "Postfix greeting hiba.");
                await writer.WriteLineAsync("EHLO mail.tatamimaster.hu");
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 250) return (false, "Postfix EHLO hiba.");
                await writer.WriteLineAsync($"MAIL FROM:<{settings.FromEmail.Trim()}>");
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 250) return (false, "Postfix MAIL FROM hiba.");
                await writer.WriteLineAsync($"RCPT TO:<{toEmail.Trim()}>");
                var rcpt = await ReadSmtpResponseAsync(reader, cts.Token);
                if (rcpt.Code != 250 && rcpt.Code != 251) return (false, "Postfix RCPT TO hiba.");
                await writer.WriteLineAsync("DATA");
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 354) return (false, "Postfix DATA hiba.");

                await writer.WriteAsync(mimePayload + ".\r\n");
                await writer.FlushAsync();
                if ((await ReadSmtpResponseAsync(reader, cts.Token)).Code != 250) return (false, "Postfix queue hiba.");

                try { await writer.WriteLineAsync("QUIT"); } catch { }
                Console.WriteLine($"[EMAIL ELKÜLDVE - LOCAL POSTFIX 127.0.0.1:25]: {settings.FromEmail} -> {toEmail} ({subject})");
                return (true, "E-mail sikeresen elküldve.");
            }
            catch
            {
                return (false, "Helyi Postfix TCP nem elérhető.");
            }
        }

        private static async Task<(bool Sent, string Message)> TrySendDirectToMxAsync(
            EmailSettingsDto settings,
            string toEmail,
            string subject,
            string htmlBody)
        {
            if (!IsLikelyEmail(toEmail))
            {
                return (false, "Érvénytelen címzett e-mail cím.");
            }

            var atIdx = toEmail.LastIndexOf('@');
            var recipientDomain = toEmail.Substring(atIdx + 1).Trim();
            var mxHosts = await ResolveMxHostsAsync(recipientDomain);
            if (mxHosts.Count == 0)
            {
                mxHosts.Add(recipientDomain);
            }

            var mimePayload = BuildMimeMessage(settings, toEmail, subject, htmlBody);
            var lastErr = "Nem sikerült csatlakozni a címzett levelezőszerveréhez.";

            foreach (var mxHost in mxHosts.Take(3))
            {
                try
                {
                    var ipv4List = (await Dns.GetHostAddressesAsync(mxHost))
                        .Where(ip => ip.AddressFamily == AddressFamily.InterNetwork && !IsPrivateOrLoopbackAddress(ip))
                        .ToArray();

                    if (ipv4List.Length == 0)
                    {
                        lastErr = $"Nincs nyilvános IPv4 cím a(z) {mxHost} MX szerverhez.";
                        continue;
                    }

                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(8));
                    using var tcp = new TcpClient(AddressFamily.InterNetwork);
                    await tcp.ConnectAsync(ipv4List[0], 25, cts.Token);

                    Stream activeStream = tcp.GetStream();
                    var reader = new StreamReader(activeStream, Encoding.ASCII, false, 1024, leaveOpen: true);
                    var writer = new StreamWriter(activeStream, Encoding.ASCII, 1024, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true };

                    var greeting = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (greeting.Code != 220)
                    {
                        lastErr = $"{mxHost} greeting hiba.";
                        continue;
                    }

                    await writer.WriteLineAsync("EHLO mail.tatamimaster.hu");
                    var ehlo = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (ehlo.Code != 250)
                    {
                        lastErr = $"{mxHost} EHLO hiba.";
                        continue;
                    }

                    // STARTTLS kötelező érvényes rendszer-tanúsítvány ellenőrzéssel
                    if (!ehlo.FullText.Contains("STARTTLS", StringComparison.OrdinalIgnoreCase))
                    {
                        lastErr = $"{mxHost} nem támogatja a titkosított STARTTLS kapcsolatot.";
                        continue;
                    }

                    await writer.WriteLineAsync("STARTTLS");
                    var tlsResp = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (tlsResp.Code != 220)
                    {
                        lastErr = $"{mxHost} STARTTLS elutasítva.";
                        continue;
                    }

                    var sslStream = new SslStream(tcp.GetStream(), leaveInnerStreamOpen: false);
                    await sslStream.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
                    {
                        TargetHost = mxHost
                    }, cts.Token);

                    activeStream = sslStream;
                    reader = new StreamReader(activeStream, Encoding.ASCII, false, 1024, leaveOpen: true);
                    writer = new StreamWriter(activeStream, Encoding.ASCII, 1024, leaveOpen: true) { NewLine = "\r\n", AutoFlush = true };

                    await writer.WriteLineAsync("EHLO mail.tatamimaster.hu");
                    ehlo = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (ehlo.Code != 250)
                    {
                        lastErr = $"{mxHost} TLS EHLO hiba.";
                        continue;
                    }

                    await writer.WriteLineAsync($"MAIL FROM:<{settings.FromEmail}>");
                    var mailFrom = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (mailFrom.Code != 250)
                    {
                        lastErr = $"{mxHost} MAIL FROM hiba.";
                        continue;
                    }

                    await writer.WriteLineAsync($"RCPT TO:<{toEmail}>");
                    var rcptTo = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (rcptTo.Code != 250 && rcptTo.Code != 251)
                    {
                        lastErr = $"{mxHost} RCPT TO hiba.";
                        continue;
                    }

                    await writer.WriteLineAsync("DATA");
                    var dataResp = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (dataResp.Code != 354)
                    {
                        lastErr = $"{mxHost} DATA hiba.";
                        continue;
                    }

                    await writer.WriteAsync(mimePayload + ".\r\n");
                    await writer.FlushAsync();
                    var queuedResp = await ReadSmtpResponseAsync(reader, cts.Token);
                    if (queuedResp.Code != 250)
                    {
                        lastErr = $"{mxHost} üzenet-elfogadási hiba.";
                        continue;
                    }

                    try { await writer.WriteLineAsync("QUIT"); } catch { }
                    Console.WriteLine($"[EMAIL ELKÜLDVE - DIRECT MX ({mxHost})]: {settings.FromEmail} -> {toEmail} ({subject})");
                    return (true, "E-mail sikeresen kézbesítve.");
                }
                catch (Exception ex)
                {
                    lastErr = $"{mxHost}: {ex.Message}";
                }
            }

            Console.WriteLine($"[DIRECT MX KÜLDÉSI FIGYELMEZTETÉS - {toEmail}]: {lastErr}");
            return (false, "Az e-mail küldés nem sikerült.");
        }

        private static async Task<(int Code, string FullText)> ReadSmtpResponseAsync(StreamReader reader, CancellationToken ct)
        {
            var sb = new StringBuilder();
            int code = 0;
            int lines = 0;
            while (lines++ < 64)
            {
                var line = await reader.ReadLineAsync(ct);
                if (line == null) break;
                sb.AppendLine(line);
                if (line.Length >= 3 && int.TryParse(line.Substring(0, 3), out int parsed))
                {
                    code = parsed;
                    if (line.Length == 3 || line[3] == ' ')
                    {
                        break;
                    }
                }
                else
                {
                    break;
                }
            }
            return (code, sb.ToString().Trim());
        }

        public static async Task<List<string>> ResolveMxHostsAsync(string domain)
        {
            var results = new List<(int Preference, string Host)>();
            var dnsServers = new[] { IPAddress.Parse("1.1.1.1"), IPAddress.Parse("8.8.8.8") };

            foreach (var dnsIp in dnsServers)
            {
                try
                {
                    Span<byte> txBytes = stackalloc byte[2];
                    RandomNumberGenerator.Fill(txBytes);
                    ushort expectedTxId = (ushort)((txBytes[0] << 8) | txBytes[1]);

                    var query = BuildDnsMxQuery(domain, expectedTxId);
                    var expectedEndpoint = new IPEndPoint(dnsIp, 53);

                    using var udp = new UdpClient();
                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                    await udp.SendAsync(query, expectedEndpoint, cts.Token);
                    var recv = await udp.ReceiveAsync(cts.Token);

                    if (!recv.RemoteEndPoint.Address.Equals(dnsIp) || recv.RemoteEndPoint.Port != 53)
                    {
                        continue;
                    }

                    var buf = recv.Buffer;
                    if (buf.Length < 12) continue;

                    ushort respTxId = (ushort)((buf[0] << 8) | buf[1]);
                    if (respTxId != expectedTxId) continue;

                    // QR bit ellenőrzése (válasz üzenetnek kell lennie)
                    if ((buf[2] & 0x80) == 0) continue;

                    int qdCount = (buf[4] << 8) | buf[5];
                    int anCount = (buf[6] << 8) | buf[7];
                    int offset = 12;

                    for (int q = 0; q < qdCount; q++)
                    {
                        ReadDnsName(buf, ref offset);
                        offset += 4;
                    }

                    for (int a = 0; a < anCount && offset + 10 <= buf.Length; a++)
                    {
                        ReadDnsName(buf, ref offset);
                        if (offset + 10 > buf.Length) break;
                        int type = (buf[offset] << 8) | buf[offset + 1];
                        int rdLen = (buf[offset + 8] << 8) | buf[offset + 9];
                        offset += 10;
                        int nextOffset = offset + rdLen;
                        if (nextOffset > buf.Length) break;

                        if (type == 15 && rdLen >= 3)
                        {
                            int pref = (buf[offset] << 8) | buf[offset + 1];
                            int nameOffset = offset + 2;
                            string mxHost = ReadDnsName(buf, ref nameOffset).TrimEnd('.');
                            if (!string.IsNullOrWhiteSpace(mxHost))
                            {
                                results.Add((pref, mxHost));
                            }
                        }
                        offset = nextOffset;
                    }

                    if (results.Count > 0) break;
                }
                catch
                {
                }
            }

            return results
                .OrderBy(r => r.Preference)
                .Select(r => r.Host)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();
        }

        private static byte[] BuildDnsMxQuery(string domain, ushort txId)
        {
            var ms = new MemoryStream();
            ms.Write(new byte[]
            {
                (byte)(txId >> 8), (byte)(txId & 0xFF),
                0x01, 0x00,
                0x00, 0x01,
                0x00, 0x00,
                0x00, 0x00,
                0x00, 0x00
            });
            var labels = domain.Trim().TrimEnd('.').Split('.', StringSplitOptions.RemoveEmptyEntries);
            foreach (var label in labels)
            {
                var bytes = Encoding.ASCII.GetBytes(label);
                ms.WriteByte((byte)bytes.Length);
                ms.Write(bytes, 0, bytes.Length);
            }
            ms.WriteByte(0x00);
            ms.Write(new byte[] { 0x00, 0x0F, 0x00, 0x01 });
            return ms.ToArray();
        }

        private static string ReadDnsName(byte[] buf, ref int offset)
        {
            var labels = new List<string>();
            int cur = offset;
            bool jumped = false;
            int jumps = 0;

            while (cur < buf.Length && jumps < 16)
            {
                byte len = buf[cur];
                if (len == 0)
                {
                    if (!jumped) offset = cur + 1;
                    break;
                }

                if ((len & 0xC0) == 0xC0)
                {
                    if (cur + 1 >= buf.Length) break;
                    int ptr = ((len & 0x3F) << 8) | buf[cur + 1];
                    if (!jumped) offset = cur + 2;
                    cur = ptr;
                    jumped = true;
                    jumps++;
                }
                else
                {
                    cur++;
                    if (cur + len > buf.Length) break;
                    labels.Add(Encoding.ASCII.GetString(buf, cur, len));
                    cur += len;
                    if (!jumped) offset = cur;
                }
            }

            return string.Join(".", labels);
        }

        private static async Task<(bool Sent, string Message)> TrySendViaLocalSendmailAsync(
            EmailSettingsDto settings,
            string toEmail,
            string subject,
            string htmlBody)
        {
            try
            {
                if (!IsLikelyEmail(toEmail) || !IsLikelyEmail(settings.FromEmail))
                {
                    return (false, "Érvénytelen e-mail cím.");
                }

                var mime = BuildMimeMessage(settings, toEmail, subject, htmlBody);

                var psi = new ProcessStartInfo
                {
                    FileName = "/usr/sbin/sendmail",
                    UseShellExecute = false,
                    RedirectStandardInput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                };
                // NINCS -t kapcsoló! A címzettet explicit pozicionális argumentumként (-- után) adjuk át,
                // így a MIME fejlécekből soha nem olvasható ki injektált címzett.
                psi.ArgumentList.Add("-i");
                psi.ArgumentList.Add("-f");
                psi.ArgumentList.Add(settings.FromEmail.Trim());
                psi.ArgumentList.Add("--");
                psi.ArgumentList.Add(toEmail.Trim());

                using var proc = Process.Start(psi);
                if (proc == null)
                {
                    return (false, "A /usr/sbin/sendmail nem indítható.");
                }

                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await proc.StandardInput.WriteAsync(mime.AsMemory(), cts.Token);
                proc.StandardInput.Close();
                await proc.WaitForExitAsync(cts.Token);

                if (proc.ExitCode == 0)
                {
                    Console.WriteLine($"[EMAIL ELKÜLDVE - POSTFIX SENDMAIL]: {settings.FromEmail} -> {toEmail} ({subject})");
                    return (true, "E-mail sikeresen elküldve.");
                }

                return (false, "Helyi kézbesítési hiba.");
            }
            catch (Exception ex)
            {
                Console.WriteLine($"[SENDMAIL HIBA]: {ex.Message}");
                return (false, "Helyi kézbesítési hiba.");
            }
        }
    }
}
