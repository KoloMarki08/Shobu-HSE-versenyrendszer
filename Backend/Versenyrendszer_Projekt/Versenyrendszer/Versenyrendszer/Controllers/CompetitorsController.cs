using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;
using Versenyrendszer.Services;

namespace Versenyrendszer.Controllers
{
    [Route("api/[controller]")]
    [ApiController]
    [RequestSizeLimit(262_144)]
    public class CompetitorsController : ControllerBase
    {
        private readonly AppDbContext _context;
        private readonly LiveArenaStateService _liveState;

        public sealed class CompetitorUpsertDto
        {
            public int Id { get; set; }
            public string? Name { get; set; }
            public int BirthYear { get; set; }
            public int Weight { get; set; }
            public string? Belt { get; set; }
            public string? Club { get; set; }
            public bool PublicityConsentAccepted { get; set; }
        }

        public CompetitorsController(AppDbContext context, LiveArenaStateService liveState)
        {
            _context = context;
            _liveState = liveState;
        }

        private static string CleanField(string? value, int maxLen)
        {
            var s = (value ?? string.Empty).Replace("<", "").Replace(">", "").Trim();
            return s.Length <= maxLen ? s : s.Substring(0, maxLen);
        }

        private async Task<bool> IsRegistrationClosedForTournamentAsync(int tournamentId)
        {
            if (_liveState.IsTournamentRegistrationLocked(tournamentId))
            {
                return true;
            }
            var t = await _context.Tournaments.AsNoTracking().FirstOrDefaultAsync(x => x.Id == tournamentId);
            return t != null && !string.IsNullOrWhiteSpace(t.Status) &&
                   t.Status.Contains("LEZÁR", StringComparison.OrdinalIgnoreCase);
        }

        private int ResolveRequestedTournamentId()
        {
            var hdr = Request.Headers["X-Tatami-Tournament-Id"].FirstOrDefault();
            return int.TryParse(hdr, out int tid) && tid > 0 ? tid : 1;
        }

        // GET: api/Competitors
        [HttpGet]
        public async Task<ActionResult<IEnumerable<Competitor>>> GetCompetitors()
        {
            return await _context.Competitors.AsNoTracking().ToListAsync();
        }

        // POST: api/Competitors
        [HttpPost]
        public async Task<ActionResult<Competitor>> PostCompetitor([FromBody] CompetitorUpsertDto? dto)
        {
            if (dto == null || string.IsNullOrWhiteSpace(dto.Name))
            {
                return BadRequest(new { error = "A versenyző nevének megadása kötelező." });
            }

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            string assignedClub = CleanField(dto.Club, 200);

            if (caller.Role == "COACH")
            {
                var ownClub = (caller.Club ?? string.Empty).Trim();
                if (string.IsNullOrEmpty(ownClub))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Az edzői fiókhoz nincs egyesület rendelve." });
                }
                if (!string.IsNullOrWhiteSpace(assignedClub) &&
                    !string.Equals(assignedClub, ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületedbe vehetsz fel versenyzőt!" });
                }
                if (await IsRegistrationClosedForTournamentAsync(ResolveRequestedTournamentId()))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A nevezés erre a versenyre már lezárult!" });
                }
                if (!dto.PublicityConsentAccepted)
                {
                    return BadRequest(new { error = "A nevezéshez kötelező a versenyzői (16 év alatti kiskorúak esetén szülői/törvényes képviselői) nyilvánossági nyilatkozat elfogadása!" });
                }
                assignedClub = ownClub;
            }

            var cleanBelt = CleanField(dto.Belt, 64);
            bool isTeamKata = string.Equals(cleanBelt, "TEAM KATA", StringComparison.OrdinalIgnoreCase);

            if (string.IsNullOrWhiteSpace(assignedClub))
            {
                return BadRequest(new { error = "A klub / egyesület megadása kötelező." });
            }
            if (string.IsNullOrWhiteSpace(cleanBelt))
            {
                return BadRequest(new { error = "Az övfokozat megadása kötelező." });
            }
            if (dto.BirthYear < 1900 || dto.BirthYear > 2100)
            {
                return BadRequest(new { error = "Érvényes születési dátum / év megadása kötelező." });
            }
            if (!isTeamKata && (dto.Weight <= 0 || dto.Weight > 350))
            {
                return BadRequest(new { error = "A versenyző testsúlyának (kg) megadása kötelező." });
            }

            var entity = new Competitor
            {
                Name = CleanField(dto.Name, 200),
                BirthYear = Math.Clamp(dto.BirthYear, 1900, 2100),
                Weight = Math.Clamp(dto.Weight, 0, 350),
                Belt = cleanBelt,
                Club = assignedClub
            };

            _context.Competitors.Add(entity);
            await _context.SaveChangesAsync();

            return Ok(entity);
        }

        // PUT: api/Competitors/5
        [HttpPut("{id}")]
        public async Task<IActionResult> PutCompetitor(int id, [FromBody] CompetitorUpsertDto? dto)
        {
            if (dto == null || id != dto.Id)
            {
                return BadRequest("A megadott ID nem egyezik a versenyző ID-jával.");
            }

            var existing = await _context.Competitors.FindAsync(id);
            if (existing == null)
            {
                return NotFound("A versenyző nem található.");
            }

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            string targetClub = CleanField(dto.Club, 200);

            if (caller.Role == "COACH")
            {
                var ownClub = (caller.Club ?? string.Empty).Trim();
                if (string.IsNullOrEmpty(ownClub) ||
                    !string.Equals((existing.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületed versenyzőit módosíthatod!" });
                }
                if (!string.IsNullOrWhiteSpace(targetClub) &&
                    !string.Equals(targetClub, ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A versenyző egyesülete nem írható át másik klubra!" });
                }
                int tournId = _liveState.GetEntityTournamentId("Competitors", id);
                if (await IsRegistrationClosedForTournamentAsync(tournId))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A nevezés lezárult, a versenyző adatai már nem módosíthatók!" });
                }
                targetClub = ownClub;
            }

            if (!string.IsNullOrWhiteSpace(dto.Name)) existing.Name = CleanField(dto.Name, 200);
            existing.BirthYear = Math.Clamp(dto.BirthYear, 1900, 2100);
            existing.Weight = Math.Clamp(dto.Weight, 0, 350);
            existing.Belt = CleanField(dto.Belt, 64);
            existing.Club = targetClub;

            await _context.SaveChangesAsync();
            return NoContent();
        }

        // DELETE: api/Competitors/5
        [HttpDelete("{id}")]
        public async Task<IActionResult> DeleteCompetitor(int id)
        {
            var competitor = await _context.Competitors.FindAsync(id);
            if (competitor == null)
            {
                return NotFound("A versenyző nem található.");
            }

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            if (caller.Role == "COACH")
            {
                var ownClub = (caller.Club ?? string.Empty).Trim();
                if (string.IsNullOrEmpty(ownClub) ||
                    !string.Equals((competitor.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületed versenyzőit törölheted!" });
                }
                int tournId = _liveState.GetEntityTournamentId("Competitors", id);
                if (await IsRegistrationClosedForTournamentAsync(tournId))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A nevezés lezárult, a versenyző már nem törölhető!" });
                }
                bool hasMatch = await _context.Matches.AsNoTracking()
                    .AnyAsync(m => m.Competitor1Id == id || m.Competitor2Id == id);
                if (hasMatch)
                {
                    return BadRequest(new { error = "A versenyző már szerepel kisorsolt mérkőzésen, ezért edzőként nem törölhető. Kérd az adminisztrátort!" });
                }
            }

            var relatedRegs = await _context.Registrations.Where(r => r.CompetitorId == id).ToListAsync();
            if (relatedRegs.Count > 0)
            {
                _context.Registrations.RemoveRange(relatedRegs);
            }

            _context.Competitors.Remove(competitor);
            await _context.SaveChangesAsync();

            return NoContent();
        }
    }
}