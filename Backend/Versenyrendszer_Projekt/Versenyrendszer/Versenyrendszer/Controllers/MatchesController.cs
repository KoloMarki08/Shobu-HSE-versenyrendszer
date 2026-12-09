using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Versenyrendszer.Models;

namespace Versenyrendszer.Controllers
{
    [Route("api/[controller]")]
    [ApiController]
    [RequestSizeLimit(262_144)]
    public class MatchesController : ControllerBase
    {
        private readonly AppDbContext _context;

        public sealed class MatchUpsertDto
        {
            public int Id { get; set; }
            public int CategoryId { get; set; }
            public int TatamiId { get; set; }
            public int? Competitor1Id { get; set; }
            public int? Competitor2Id { get; set; }
            public int MatchOrder { get; set; }
            public bool IsFinished { get; set; }
            public int? WinnerId { get; set; }
        }

        public MatchesController(AppDbContext context)
        {
            _context = context;
        }

        [HttpGet]
        public async Task<ActionResult<IEnumerable<Match>>> GetMatches()
        {
            return await _context.Matches
                .AsNoTracking()
                .Include(m => m.Category)
                .Include(m => m.Tatami)
                .Include(m => m.Competitor1)
                .Include(m => m.Competitor2)
                .ToListAsync();
        }

        [HttpPost]
        public async Task<ActionResult<Match>> PostMatch([FromBody] MatchUpsertDto? dto)
        {
            if (dto == null || dto.CategoryId <= 0 || dto.TatamiId <= 0)
            {
                return BadRequest(new { error = "Érvénytelen kategória- vagy tatami-azonosító." });
            }

            var entity = new Match
            {
                CategoryId = dto.CategoryId,
                TatamiId = dto.TatamiId,
                Competitor1Id = dto.Competitor1Id,
                Competitor2Id = dto.Competitor2Id,
                MatchOrder = dto.MatchOrder,
                IsFinished = dto.IsFinished,
                WinnerId = dto.WinnerId
            };

            _context.Matches.Add(entity);
            await _context.SaveChangesAsync();
            return Ok(entity);
        }

        [HttpPut("{id}")]
        public async Task<IActionResult> PutMatch(int id, [FromBody] MatchUpsertDto? dto)
        {
            if (dto == null || id != dto.Id) return BadRequest();
            var existing = await _context.Matches.FindAsync(id);
            if (existing == null) return NotFound();

            existing.CategoryId = dto.CategoryId;
            existing.TatamiId = dto.TatamiId;
            existing.Competitor1Id = dto.Competitor1Id;
            existing.Competitor2Id = dto.Competitor2Id;
            existing.MatchOrder = dto.MatchOrder;
            existing.IsFinished = dto.IsFinished;
            existing.WinnerId = dto.WinnerId;

            await _context.SaveChangesAsync();
            return NoContent();
        }

        [HttpDelete("{id}")]
        public async Task<IActionResult> DeleteMatch(int id)
        {
            var match = await _context.Matches.FindAsync(id);
            if (match == null) return NotFound();
            _context.Matches.Remove(match);
            await _context.SaveChangesAsync();
            return NoContent();
        }
    }
}