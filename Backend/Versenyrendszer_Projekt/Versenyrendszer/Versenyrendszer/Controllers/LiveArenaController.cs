using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;
using Versenyrendszer.Services;

namespace Versenyrendszer.Controllers
{
    [Route("api/[controller]")]
    [ApiController]
    public class LiveArenaController : ControllerBase
    {
        private static readonly HashSet<string> AdminAllowedSharedKeys = new(StringComparer.Ordinal)
        {
            "kataEredmenyek", "kataDontoMeccsIdk", "kumiteReszletek", "versenyAdatMap",
            "nevezesLezarva", "oklevelSablonok", "versenyMellekletek", "dijatadoAllapot",
            "versenyBeallitasok", "versenyzoExtraAdatok", "tatamiKlubSablonok_v1"
        };

        private static readonly HashSet<string> JudgeAllowedSharedKeys = new(StringComparer.Ordinal)
        {
            "kataEredmenyek", "kataDontoMeccsIdk", "kumiteReszletek",
            "dijatadoAllapot", "versenyAdatMap", "versenyzoExtraAdatok"
        };

        private readonly LiveArenaStateService _liveState;
        private readonly AppDbContext _context;

        public LiveArenaController(LiveArenaStateService liveState, AppDbContext context)
        {
            _liveState = liveState;
            _context = context;
        }

        // GET: api/LiveArena/snapshot?sinceVersion=0
        [HttpGet("snapshot")]
        public IActionResult GetSnapshot([FromQuery] long sinceVersion = 0)
        {
            var caller = AuthService.GetVerifiedCaller(HttpContext);
            var snap = _liveState.GetSnapshot(sinceVersion, caller);
            return Content(snap.ToJsonString(), "application/json; charset=utf-8");
        }

        // GET: api/LiveArena/network-info
        [HttpGet("network-info")]
        public IActionResult GetNetworkInfo()
        {
            var ips = LiveArenaStateService.GetLocalLanIpv4Addresses();
            return Ok(new
            {
                lanIps = ips,
                httpPort = 5008,
                httpsPort = 7045
            });
        }

        // POST: api/LiveArena/tatami
        [HttpPost("tatami")]
        [RequestSizeLimit(262_144)]
        public IActionResult UpdateTatami([FromBody] JsonObject payload)
        {
            if (payload == null) return BadRequest();
            string tatamiKey = payload["tatamiId"]?.ToString()
                               ?? payload["tatamiKey"]?.ToString()
                               ?? "default";
            var updated = _liveState.UpdateTatamiState(tatamiKey, payload);
            return Content(updated.ToJsonString(), "application/json; charset=utf-8");
        }

        // POST: api/LiveArena/shared
        [HttpPost("shared")]
        [RequestSizeLimit(4_194_304)]
        public async Task<IActionResult> UpdateShared([FromBody] JsonObject payload)
        {
            if (payload == null) return BadRequest();
            string? key = payload["key"]?.GetValue<string>();
            if (string.IsNullOrWhiteSpace(key)) return BadRequest(new { error = "Hiányzó kulcs (key)." });

            bool merge = payload["merge"]?.GetValue<bool>() ?? true;
            JsonNode? val = payload["value"];
            var caller = AuthService.GetVerifiedCaller(HttpContext);

            if (caller.Role == "ADMIN")
            {
                if (!AdminAllowedSharedKeys.Contains(key))
                {
                    return BadRequest(new { error = "Nem engedélyezett megosztott állapotkulcs." });
                }
                var adminRes = _liveState.UpdateSharedState(key, val, merge);
                return Content(adminRes.ToJsonString(), "application/json; charset=utf-8");
            }

            if (caller.Role == "JUDGE")
            {
                if (!JudgeAllowedSharedKeys.Contains(key))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Bírói jogosultsággal ez a beállítási kulcs nem módosítható." });
                }
                var judgeRes = _liveState.UpdateSharedState(key, val, merge);
                return Content(judgeRes.ToJsonString(), "application/json; charset=utf-8");
            }

            // COACH: kizárólag saját klubjára korlátozott kulcsok és max 256 KB
            if (Request.ContentLength > 262_144)
            {
                return StatusCode(StatusCodes.Status413PayloadTooLarge, new { error = "Túl nagy edzői adatcsomag." });
            }

            var ownClub = (caller.Club ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(ownClub))
            {
                return StatusCode(StatusCodes.Status403Forbidden, new { error = "Az edzői fiókhoz nincs egyesület rendelve." });
            }

            if (string.Equals(key, "tatamiKlubSablonok_v1", StringComparison.Ordinal))
            {
                if (val is not JsonObject rosterObj)
                {
                    return BadRequest(new { error = "Érvénytelen csapatsablon-formátum." });
                }
                var ownKey = ownClub.ToLowerInvariant();
                var scopedObj = new JsonObject();
                foreach (var kv in rosterObj)
                {
                    if (!string.Equals(kv.Key.Trim(), ownKey, StringComparison.OrdinalIgnoreCase))
                    {
                        return StatusCode(StatusCodes.Status403Forbidden, new { error = "Más egyesület csapatsablonja nem módosítható!" });
                    }
                    scopedObj[ownKey] = kv.Value?.DeepClone();
                }
                var coachRosterRes = _liveState.UpdateSharedState(key, scopedObj, mergeObject: true);
                return Content(coachRosterRes.ToJsonString(), "application/json; charset=utf-8");
            }

            if (string.Equals(key, "versenyzoExtraAdatok", StringComparison.Ordinal))
            {
                if (val is not JsonObject extraObj)
                {
                    return BadRequest(new { error = "Érvénytelen versenyzői extra adat formátum." });
                }
                var compIds = new List<int>();
                foreach (var kv in extraObj)
                {
                    if (!int.TryParse(kv.Key, out int cid) || cid <= 0)
                    {
                        return BadRequest(new { error = "Érvénytelen versenyző azonosító." });
                    }
                    compIds.Add(cid);
                }

                var comps = await _context.Competitors
                    .AsNoTracking()
                    .Where(c => compIds.Contains(c.Id))
                    .Select(c => new { c.Id, c.Club })
                    .ToListAsync();

                if (comps.Count != compIds.Count ||
                    comps.Any(c => !string.Equals((c.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase)))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületed versenyzőinek adatai módosíthatók!" });
                }

                var sanitizedExtra = new JsonObject();
                foreach (var kv in extraObj)
                {
                    if (kv.Value is not JsonObject item) continue;
                    var rawDate = item["birthDate"]?.GetValue<string>() ?? string.Empty;
                    var cleanDate = Regex.IsMatch(rawDate, @"^\d{4}-\d{2}-\d{2}$") ? rawDate : string.Empty;
                    var rawGender = (item["gender"]?.GetValue<string>() ?? string.Empty).Replace("<", "").Replace(">", "").Trim();
                    if (rawGender.Length > 32) rawGender = rawGender.Substring(0, 32);
                    sanitizedExtra[kv.Key] = new JsonObject
                    {
                        ["birthDate"] = cleanDate,
                        ["gender"] = rawGender
                    };
                }

                var extraRes = _liveState.UpdateSharedState(key, sanitizedExtra, mergeObject: true);
                return Content(extraRes.ToJsonString(), "application/json; charset=utf-8");
            }

            if (string.Equals(key, "versenyAdatMap", StringComparison.Ordinal))
            {
                if (val is not JsonObject mapObj)
                {
                    return BadRequest(new { error = "Érvénytelen versenyAdatMap formátum." });
                }

                var ownCompIds = await _context.Competitors
                    .AsNoTracking()
                    .Where(c => c.Club != null && c.Club.Trim().ToLower() == ownClub.ToLower())
                    .Select(c => c.Id)
                    .ToHashSetAsync();

                var ownRegIds = await _context.Registrations
                    .AsNoTracking()
                    .Include(r => r.Competitor)
                    .Where(r => r.Competitor != null && r.Competitor.Club != null && r.Competitor.Club.Trim().ToLower() == ownClub.ToLower())
                    .Select(r => r.Id)
                    .ToHashSetAsync();

                _liveState.TryMergeCoachVersenyAdatMap(mapObj, (typeName, id) =>
                    typeName == "Competitors" ? ownCompIds.Contains(id) :
                    typeName == "Registrations" && ownRegIds.Contains(id));

                return Ok(new { ok = true, version = _liveState.CurrentVersion });
            }

            return StatusCode(StatusCodes.Status403Forbidden, new { error = "Edzői jogosultsággal ez a megosztott állapotkulcs nem módosítható." });
        }

        // POST: api/LiveArena/notify
        [HttpPost("notify")]
        [RequestSizeLimit(16_384)]
        public IActionResult NotifyChange([FromBody] JsonObject? payload)
        {
            string source = payload?["source"]?.ToString() ?? "manual";
            _liveState.NotifyDatabaseChanged(source);
            return Ok(new { ok = true, version = _liveState.CurrentVersion });
        }

        // GET: api/LiveArena/stream (Valós idejű Server-Sent Events csatorna)
        [HttpGet("stream")]
        public async Task StreamEvents(CancellationToken cancellationToken)
        {
            Response.Headers["Content-Type"] = "text/event-stream; charset=utf-8";
            Response.Headers["Cache-Control"] = "no-cache, no-transform";
            Response.Headers["Connection"] = "keep-alive";
            Response.Headers["X-Accel-Buffering"] = "no";

            await Response.Body.FlushAsync(cancellationToken);

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            var (clientId, reader) = _liveState.SubscribeSse();
            try
            {
                // Azonnali kezdő pillanatkép küldése csatlakozáskor (anonim klienseknek szűrve)
                var initialSnap = _liveState.GetSnapshot(0, caller).ToJsonString();
                await Response.WriteAsync($"event: snapshot\ndata: {initialSnap}\n\n", cancellationToken);
                await Response.Body.FlushAsync(cancellationToken);

                while (!cancellationToken.IsCancellationRequested)
                {
                    using var keepAliveCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                    keepAliveCts.CancelAfter(TimeSpan.FromSeconds(15));

                    try
                    {
                        var msg = await reader.ReadAsync(keepAliveCts.Token);
                        await Response.WriteAsync(msg, cancellationToken);
                        await Response.Body.FlushAsync(cancellationToken);
                    }
                    catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                    {
                        // 15 mp-es szívverés (keep-alive), hogy a Wi-Fi router / böngésző ne bontsa le a kapcsolatot
                        await Response.WriteAsync(": keepalive\n\n", cancellationToken);
                        await Response.Body.FlushAsync(cancellationToken);
                    }
                }
            }
            catch (OperationCanceledException)
            {
                // Normál kliens lecsatlakozás (pl. lap bezárása)
            }
            finally
            {
                _liveState.UnsubscribeSse(clientId);
            }
        }
    }
}
