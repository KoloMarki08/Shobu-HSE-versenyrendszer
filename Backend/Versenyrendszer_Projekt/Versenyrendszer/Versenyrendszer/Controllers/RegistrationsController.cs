using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;
using Versenyrendszer.Services;

namespace Versenyrendszer.Controllers
{
    [Route("api/[controller]")]
    [ApiController]
    [RequestSizeLimit(262_144)]
    public class RegistrationsController : ControllerBase
    {
        private readonly AppDbContext _context;
        private readonly LiveArenaStateService _liveState;

        public sealed class RegistrationUpsertDto
        {
            public int Id { get; set; }
            public int CompetitorId { get; set; }
            public int CategoryId { get; set; }
            public int? Placement { get; set; }
            public int? Score { get; set; }
            public bool IsSeeded { get; set; }
            public bool PublicityConsentAccepted { get; set; }
        }

        public RegistrationsController(AppDbContext context, LiveArenaStateService liveState)
        {
            _context = context;
            _liveState = liveState;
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

        // GET: api/Registrations
        [HttpGet]
        public async Task<ActionResult<IEnumerable<Registration>>> GetRegistrations()
        {
            return await _context.Registrations
                .AsNoTracking()
                .Include(r => r.Competitor)
                .Include(r => r.Category)
                .ToListAsync();
        }

        // POST: api/Registrations
        [HttpPost]
        public async Task<ActionResult<Registration>> PostRegistration([FromBody] RegistrationUpsertDto? dto)
        {
            if (dto == null || dto.CompetitorId <= 0 || dto.CategoryId <= 0)
            {
                return BadRequest(new { error = "Érvénytelen versenyző- vagy kategória-azonosító." });
            }

            var competitor = await _context.Competitors.AsNoTracking().FirstOrDefaultAsync(c => c.Id == dto.CompetitorId);
            if (competitor == null)
            {
                return BadRequest(new { error = "A megadott versenyző nem létezik." });
            }

            var categoryExists = await _context.Categories.AsNoTracking().AnyAsync(c => c.Id == dto.CategoryId);
            if (!categoryExists)
            {
                return BadRequest(new { error = "A megadott kategória nem létezik." });
            }

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            bool isCoach = caller.Role == "COACH";

            if (isCoach)
            {
                var ownClub = (caller.Club ?? string.Empty).Trim();
                if (string.IsNullOrEmpty(ownClub) ||
                    !string.Equals((competitor.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületed versenyzőjét nevezheted be!" });
                }

                int tournId = _liveState.GetEntityTournamentId("Categories", dto.CategoryId);
                if (await IsRegistrationClosedForTournamentAsync(tournId))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A nevezés erre a versenyre már lezárult!" });
                }
                if (!dto.PublicityConsentAccepted)
                {
                    return BadRequest(new { error = "A nevezéshez kötelező a versenyzői (16 év alatti kiskorúak esetén szülői/törvényes képviselői) nyilvánossági nyilatkozat elfogadása!" });
                }
            }

            var entity = new Registration
            {
                CompetitorId = dto.CompetitorId,
                CategoryId = dto.CategoryId,
                Placement = isCoach ? null : dto.Placement,
                Score = isCoach ? null : dto.Score,
                IsSeeded = !isCoach && dto.IsSeeded
            };

            _context.Registrations.Add(entity);
            await _context.SaveChangesAsync();
            return Ok(entity);
        }

        // PUT: api/Registrations/5
        [HttpPut("{id}")]
        public async Task<IActionResult> PutRegistration(int id, [FromBody] RegistrationUpsertDto? dto)
        {
            if (dto == null || id != dto.Id)
            {
                return BadRequest("A megadott ID nem egyezik a nevezés ID-jával.");
            }

            var existing = await _context.Registrations
                .Include(r => r.Competitor)
                .FirstOrDefaultAsync(r => r.Id == id);
            if (existing == null)
            {
                return NotFound("A nevezés nem található.");
            }

            var newCompetitor = await _context.Competitors.AsNoTracking().FirstOrDefaultAsync(c => c.Id == dto.CompetitorId);
            if (newCompetitor == null)
            {
                return BadRequest(new { error = "A megadott versenyző nem létezik." });
            }

            var categoryExists = await _context.Categories.AsNoTracking().AnyAsync(c => c.Id == dto.CategoryId);
            if (!categoryExists)
            {
                return BadRequest(new { error = "A megadott kategória nem létezik." });
            }

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            bool isCoach = caller.Role == "COACH";

            if (isCoach)
            {
                var ownClub = (caller.Club ?? string.Empty).Trim();
                if (string.IsNullOrEmpty(ownClub) ||
                    existing.Competitor == null ||
                    !string.Equals((existing.Competitor.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals((newCompetitor.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületed nevezéseit módosíthatod!" });
                }

                int existingTournId = _liveState.GetEntityTournamentId("Categories", existing.CategoryId);
                int newTournId = _liveState.GetEntityTournamentId("Categories", dto.CategoryId);
                if (await IsRegistrationClosedForTournamentAsync(existingTournId) ||
                    await IsRegistrationClosedForTournamentAsync(newTournId))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A nevezés lezárult, már nem módosítható!" });
                }
            }

            existing.CompetitorId = dto.CompetitorId;
            existing.CategoryId = dto.CategoryId;
            if (!isCoach)
            {
                existing.Placement = dto.Placement;
                existing.Score = dto.Score;
                existing.IsSeeded = dto.IsSeeded;
            }

            await _context.SaveChangesAsync();
            return NoContent();
        }

        // DELETE: api/Registrations/5
        [HttpDelete("{id}")]
        public async Task<IActionResult> DeleteRegistration(int id)
        {
            var registration = await _context.Registrations
                .Include(r => r.Competitor)
                .FirstOrDefaultAsync(r => r.Id == id);
            if (registration == null)
            {
                return NoContent();
            }

            var caller = AuthService.GetVerifiedCaller(HttpContext);
            if (caller.Role == "COACH")
            {
                var ownClub = (caller.Club ?? string.Empty).Trim();
                if (string.IsNullOrEmpty(ownClub) ||
                    registration.Competitor == null ||
                    !string.Equals((registration.Competitor.Club ?? string.Empty).Trim(), ownClub, StringComparison.OrdinalIgnoreCase))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "Csak a saját egyesületed nevezéseit törölheted!" });
                }

                int tournId = _liveState.GetEntityTournamentId("Categories", registration.CategoryId);
                if (await IsRegistrationClosedForTournamentAsync(tournId))
                {
                    return StatusCode(StatusCodes.Status403Forbidden, new { error = "A nevezés lezárult, a nevezés már nem törölhető!" });
                }
            }

            _context.Registrations.Remove(registration);
            await _context.SaveChangesAsync();

            return NoContent();
        }
    }
}
