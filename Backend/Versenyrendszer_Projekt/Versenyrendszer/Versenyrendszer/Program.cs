using System.Net;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Hubs;
using Versenyrendszer.Models;
using Versenyrendszer.Services;

var builder = WebApplication.CreateBuilder(args);

var connectionString = builder.Configuration.GetConnectionString("DefaultConnection");
ServerVersion serverVersion;
try
{
    serverVersion = ServerVersion.AutoDetect(connectionString);
}
catch
{
    serverVersion = new MariaDbServerVersion(new Version(10, 4, 32));
}

builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseMySql(connectionString, serverVersion));

var dpKeysDir = Path.Combine(builder.Environment.ContentRootPath, "App_Data", "dp_keys");
Directory.CreateDirectory(dpKeysDir);
AuthService.TryRestrictDirectoryPermissions(dpKeysDir);
builder.Services.AddDataProtection()
    .PersistKeysToFileSystem(new DirectoryInfo(dpKeysDir))
    .SetApplicationName("TatamiMasterVersenyrendszer");

builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    options.ForwardLimit = 1;
    options.KnownNetworks.Clear();
    options.KnownProxies.Clear();
    options.KnownProxies.Add(IPAddress.Loopback);
    options.KnownProxies.Add(IPAddress.IPv6Loopback);
});

builder.Services.AddControllers();
builder.Services.AddSignalR();
builder.Services.AddSingleton<LiveArenaStateService>();
builder.Services.AddSingleton<PublicReadCacheService>();
builder.Services.AddSingleton<AuthService>();
builder.Services.AddSingleton<EmailService>();
builder.Services.AddSingleton<WebAuthnService>();
builder.Services.AddOpenApi();

bool isDevEnv = builder.Environment.IsDevelopment();

bool IsAllowedCorsOrigin(string? origin)
{
    if (string.IsNullOrWhiteSpace(origin) || !Uri.TryCreate(origin, UriKind.Absolute, out var uri))
    {
        return false;
    }

    var host = uri.Host;
    if (string.Equals(host, "tatamimaster.hu", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(host, "www.tatamimaster.hu", StringComparison.OrdinalIgnoreCase))
    {
        // Éles domainen kizárólag titkosított HTTPS eredet engedélyezett
        return string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
    }

    if (!isDevEnv)
    {
        return false;
    }

    if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(host, "::1", StringComparison.OrdinalIgnoreCase))
    {
        return true;
    }

    if (IPAddress.TryParse(host, out var ip) && ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
    {
        var b = ip.GetAddressBytes();
        if (b[0] == 10) return true;
        if (b[0] == 192 && b[1] == 168) return true;
        if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
        if (b[0] == 127) return true;
    }

    return false;
}

builder.Services.AddCors(options =>
{
    options.AddPolicy("AllowAll",
        policy => policy.SetIsOriginAllowed(IsAllowedCorsOrigin)
                        .AllowAnyMethod()
                        .AllowAnyHeader()
                        .AllowCredentials());
});

var app = builder.Build();

using (var scope = app.Services.CreateScope())
{
    try
    {
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        db.Database.Migrate();

        await AuthService.EnsureDefaultUsersAndHashesAsync(db, app.Environment.IsDevelopment());

        if (!db.Tournaments.Any())
        {
            db.Tournaments.Add(new Tournament
            {
                Name = "Shobu HSE Országos Bajnokság 2026",
                Date = DateTime.UtcNow.Date,
                Status = "ÉLŐ / NYITVA",
                Organizer = "Shobu HSE"
            });
            db.SaveChanges();
        }
        else
        {
            var alapVerseny = db.Tournaments.FirstOrDefault(t => t.Id == 1);
            if (alapVerseny != null)
            {
                bool updated = false;
                if (string.Equals(alapVerseny.Organizer?.Trim(), "Vácrátóti HSE - Tornai Bálint", StringComparison.OrdinalIgnoreCase))
                {
                    alapVerseny.Organizer = "Shobu HSE";
                    updated = true;
                }
                if (alapVerseny.Date.Date == new DateTime(2026, 5, 20) &&
                    DateTime.UtcNow.Date > alapVerseny.Date.Date &&
                    !(alapVerseny.Status ?? string.Empty).Contains("LEZÁR", StringComparison.OrdinalIgnoreCase))
                {
                    alapVerseny.Date = DateTime.UtcNow.Date;
                    updated = true;
                }
                if (updated) db.SaveChanges();
            }
        }

        if (!db.Tatamis.Any())
        {
            db.Tatamis.AddRange(
                new Tatami { Name = "Tatami A" },
                new Tatami { Name = "Tatami B" },
                new Tatami { Name = "Tatami C" }
            );
            db.SaveChanges();
        }
    }
    catch (Exception ex)
    {
        Console.WriteLine($"[ADATBÁZIS AUTOMATIKUS INICIALIZÁLÁS FIGYELMEZTETÉS]: {ex.Message}");
    }
}

app.UseForwardedHeaders();
app.UseCors("AllowAll");

if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
}

app.Use(async (context, next) =>
{
    try
    {
        await next();
    }
    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
    {
    }
    catch (Exception ex)
    {
        Console.WriteLine($"[BACKEND HIBA - {context.Request.Path}]: {ex.Message}");
        if (!context.Response.HasStarted)
        {
            context.Response.StatusCode = 500;
            context.Response.ContentType = "application/json; charset=utf-8";
            if (app.Environment.IsDevelopment())
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    error = "Szerveroldali adatbázis- vagy feldolgozási hiba történt.",
                    details = ex.Message
                });
            }
            else
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    error = "Szerveroldali feldolgozási hiba történt."
                });
            }
        }
    }
});

app.Use(async (context, next) =>
{
    // 1. Biztonsági HTTP fejlécek
    context.Response.Headers["X-Content-Type-Options"] = "nosniff";
    context.Response.Headers["X-Frame-Options"] = "SAMEORIGIN";
    context.Response.Headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
    context.Response.Headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()";
    context.Response.Headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'self'";
    if (context.Request.IsHttps)
    {
        context.Response.Headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
    }

    // 2. Szerveroldali API hitelesítés (élő DB visszavonás-ellenőrzéssel) és Fail-Closed szerepkör-védelem
    var method = context.Request.Method.ToUpperInvariant();
    var path = (context.Request.Path.Value ?? string.Empty).TrimEnd('/');

    if (path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase) && method != "OPTIONS")
    {
        if (string.Equals(method, "GET", StringComparison.Ordinal) &&
            !context.Request.QueryString.HasValue &&
            PublicReadCacheService.TryResolvePublicTableKey(path, out var publicCacheKey))
        {
            var readCache = context.RequestServices.GetRequiredService<PublicReadCacheService>();
            var jsonBytes = await readCache.GetJsonBytesAsync(publicCacheKey, context.RequestAborted);
            context.Response.StatusCode = StatusCodes.Status200OK;
            context.Response.ContentType = "application/json; charset=utf-8";
            context.Response.Headers["Cache-Control"] = "no-store";
            context.Response.ContentLength = jsonBytes.Length;
            await context.Response.Body.WriteAsync(jsonBytes, context.RequestAborted);
            return;
        }

        var authService = context.RequestServices.GetRequiredService<AuthService>();
        var db = context.RequestServices.GetRequiredService<AppDbContext>();
        var caller = await authService.ValidateRequestAsync(context, db);

        bool isPublicRead = string.Equals(method, "GET", StringComparison.Ordinal) &&
                            (path.Equals("/api/Tournaments", StringComparison.OrdinalIgnoreCase) ||
                             path.StartsWith("/api/Tournaments/", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/Categories", StringComparison.OrdinalIgnoreCase) ||
                             path.StartsWith("/api/Categories/", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/Tatamis", StringComparison.OrdinalIgnoreCase) ||
                             path.StartsWith("/api/Tatamis/", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/Competitors", StringComparison.OrdinalIgnoreCase) ||
                             path.StartsWith("/api/Competitors/", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/Registrations", StringComparison.OrdinalIgnoreCase) ||
                             path.StartsWith("/api/Registrations/", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/Matches", StringComparison.OrdinalIgnoreCase) ||
                             path.StartsWith("/api/Matches/", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/LiveArena/snapshot", StringComparison.OrdinalIgnoreCase) ||
                             path.Equals("/api/LiveArena/stream", StringComparison.OrdinalIgnoreCase));

        bool isPublicAuthWrite = string.Equals(method, "POST", StringComparison.Ordinal) &&
                                 (path.Equals("/api/Users/login", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/Users/register", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/Users", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/WebAuthn/login/verify-2fa", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/WebAuthn/login/verify-totp", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/WebAuthn/login/verify-recovery", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/WebAuthn/passkey/options", StringComparison.OrdinalIgnoreCase) ||
                                  path.Equals("/api/WebAuthn/passkey/verify", StringComparison.OrdinalIgnoreCase));

        if (!isPublicRead && !isPublicAuthWrite)
        {
            if (!caller.Valid)
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                context.Response.ContentType = "application/json; charset=utf-8";
                await context.Response.WriteAsJsonAsync(new { error = "Hitelesítés szükséges! Jelentkezz be újra." });
                return;
            }

            bool isSuperAdminResetEndpoint =
                path.Equals("/api/Tournaments/reset-seed", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/Tournaments/reset-empty", StringComparison.OrdinalIgnoreCase);

            bool isAdminEndpoint =
                path.Equals("/api/Tournaments", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Tournaments/", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/Categories", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Categories/", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/Tatamis", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Tatamis/", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/Users", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Users/", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/WebAuthn/admin/", StringComparison.OrdinalIgnoreCase);

            bool isBiometricSelfServiceEndpoint =
                path.StartsWith("/api/WebAuthn/", StringComparison.OrdinalIgnoreCase) &&
                !path.StartsWith("/api/WebAuthn/admin/", StringComparison.OrdinalIgnoreCase);

            bool isJudgeOrAdminEndpoint =
                path.Equals("/api/Matches", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Matches/", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/LiveArena/tatami", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/LiveArena/network-info", StringComparison.OrdinalIgnoreCase);

            bool isCoachOrHigherEndpoint =
                path.Equals("/api/Competitors", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Competitors/", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/Registrations", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/api/Registrations/", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/LiveArena/shared", StringComparison.OrdinalIgnoreCase) ||
                path.Equals("/api/LiveArena/notify", StringComparison.OrdinalIgnoreCase);

            // Fail-closed alapérték: minden fel nem sorolt /api/* útvonal alapból tiltott!
            bool allowed = false;
            if (isSuperAdminResetEndpoint)
            {
                allowed = caller.Role == "ADMIN" && AuthService.IsSuperAdmin(caller.Username);
            }
            else if (isAdminEndpoint)
            {
                allowed = caller.Role == "ADMIN";
            }
            else if (isBiometricSelfServiceEndpoint)
            {
                allowed = caller.Role == "ADMIN" || caller.Role == "COACH";
            }
            else if (isJudgeOrAdminEndpoint)
            {
                allowed = caller.Role == "ADMIN" || caller.Role == "JUDGE";
            }
            else if (isCoachOrHigherEndpoint)
            {
                allowed = caller.Role == "ADMIN" || caller.Role == "JUDGE" || caller.Role == "COACH";
            }

            if (!allowed)
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                context.Response.ContentType = "application/json; charset=utf-8";
                var errMsg = isSuperAdminResetEndpoint
                    ? "Az adatbázis lenullázása és a gyári mintaadatok betöltése kizárólag a KoloMarki fiókkal engedélyezett!"
                    : "Nincs megfelelő jogosultság ehhez a művelethez.";
                await context.Response.WriteAsJsonAsync(new { error = errMsg });
                return;
            }
        }
    }

    // 3. Automatikus élő szinkronizációs értesítés adatváltozáskor (POST / PUT / DELETE)
    bool isStateMutatingMethod = method == "POST" || method == "PUT" || method == "DELETE";
    PublicReadCacheService? readCacheForMutation = null;
    if (isStateMutatingMethod &&
        path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase) &&
        !path.Equals("/api/LiveArena/tatami", StringComparison.OrdinalIgnoreCase))
    {
        readCacheForMutation = context.RequestServices.GetRequiredService<PublicReadCacheService>();
        context.Response.OnStarting(() =>
        {
            readCacheForMutation.InvalidateAll();
            return Task.CompletedTask;
        });
    }

    try
    {
        await next();
        readCacheForMutation?.InvalidateAll();

        if (isStateMutatingMethod &&
            context.Response.StatusCode >= 200 && context.Response.StatusCode < 400)
        {
            if (path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase) &&
                !path.StartsWith("/api/LiveArena", StringComparison.OrdinalIgnoreCase) &&
                !path.StartsWith("/api/Auth", StringComparison.OrdinalIgnoreCase) &&
                !path.StartsWith("/api/WebAuthn", StringComparison.OrdinalIgnoreCase) &&
                !path.Equals("/api/Users/login", StringComparison.OrdinalIgnoreCase))
            {
                var liveArena = context.RequestServices.GetRequiredService<LiveArenaStateService>();
                if (path.EndsWith("/reset-seed", StringComparison.OrdinalIgnoreCase))
                {
                    liveArena.ResetAll();
                }
                else
                {
                    liveArena.NotifyDatabaseChanged(path);
                }
            }
        }
    }
    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
    {
    }
    catch (Exception ex)
    {
        Console.WriteLine($"[BIZTONSÁGI / ADATBÁZIS NAPLÓ]: {ex.Message}");
        if (!context.Response.HasStarted)
        {
            context.Response.StatusCode = 500;
            await context.Response.WriteAsJsonAsync(new { error = "Belső szerverhiba történt." });
        }
    }
});

app.UseWhen(
    ctx => app.Environment.IsDevelopment() &&
           (string.Equals(ctx.Request.Host.Host, "localhost", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(ctx.Request.Host.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)),
    subApp => subApp.UseHttpsRedirection()
);

app.UseAuthorization();
app.MapControllers();
app.MapHub<LiveArenaHub>("/hubs/arena");

app.Lifetime.ApplicationStarted.Register(() =>
{
    var lanIps = LiveArenaStateService.GetLocalLanIpv4Addresses();
    var ipInfo = lanIps.Count > 0 ? string.Join(", ", lanIps.Select(ip => $"http://{ip}:5008")) : "nincs aktív Wi-Fi/LAN IP";
    Console.WriteLine("========================================================================");
    Console.WriteLine("[TATAMI MASTER LIVE ARENA] Valós idejű C# Backend AKTÍV!");
    Console.WriteLine("  -> Élő SSE Stream:   https://localhost:7045/api/LiveArena/stream");
    Console.WriteLine("  -> SignalR Hub:      https://localhost:7045/hubs/arena");
    Console.WriteLine($"  -> Csarnok LAN API:  {ipInfo}");
    Console.WriteLine("========================================================================");
});

app.Run();
