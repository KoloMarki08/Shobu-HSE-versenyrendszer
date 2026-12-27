using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Versenyrendszer.Models;

namespace Versenyrendszer.Services
{
    public class PublicReadCacheService
    {
        private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(3);
        private static readonly TimeSpan QueryTimeout = TimeSpan.FromSeconds(15);
        private static readonly byte[] EmptyJsonArrayBytes = "[]"u8.ToArray();

        private readonly IServiceScopeFactory _scopeFactory;
        private readonly JsonSerializerOptions _jsonOptions;

        private long _mutationEpoch = 1;
        private readonly ConcurrentDictionary<string, CacheEntry> _cache = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, FlightState> _inFlight = new(StringComparer.OrdinalIgnoreCase);
        private readonly object _flightLock = new();

        private sealed record CacheEntry(byte[] JsonBytes, long Epoch, long ExpiresAtTick64);

        private sealed class FlightState
        {
            public readonly long Epoch;
            public Task<byte[]> Task = null!;

            public FlightState(long epoch)
            {
                Epoch = epoch;
            }
        }

        public PublicReadCacheService(
            IServiceScopeFactory scopeFactory,
            IOptions<JsonOptions>? mvcJsonOptions = null)
        {
            _scopeFactory = scopeFactory;
            _jsonOptions = mvcJsonOptions?.Value?.JsonSerializerOptions
                ?? new JsonSerializerOptions(JsonSerializerDefaults.Web);
        }

        public static bool TryResolvePublicTableKey(string trimmedPath, out string key)
        {
            if (string.Equals(trimmedPath, "/api/Tournaments", StringComparison.OrdinalIgnoreCase))
            {
                key = "Tournaments";
                return true;
            }
            if (string.Equals(trimmedPath, "/api/Categories", StringComparison.OrdinalIgnoreCase))
            {
                key = "Categories";
                return true;
            }
            if (string.Equals(trimmedPath, "/api/Tatamis", StringComparison.OrdinalIgnoreCase))
            {
                key = "Tatamis";
                return true;
            }
            if (string.Equals(trimmedPath, "/api/Competitors", StringComparison.OrdinalIgnoreCase))
            {
                key = "Competitors";
                return true;
            }
            if (string.Equals(trimmedPath, "/api/Registrations", StringComparison.OrdinalIgnoreCase))
            {
                key = "Registrations";
                return true;
            }
            if (string.Equals(trimmedPath, "/api/Matches", StringComparison.OrdinalIgnoreCase))
            {
                key = "Matches";
                return true;
            }

            key = string.Empty;
            return false;
        }

        public void InvalidateAll()
        {
            Interlocked.Increment(ref _mutationEpoch);
            _cache.Clear();
            lock (_flightLock)
            {
                _inFlight.Clear();
            }
        }

        public async Task<byte[]> GetJsonBytesAsync(string key, CancellationToken requestAborted)
        {
            requestAborted.ThrowIfCancellationRequested();

            long epoch = Interlocked.Read(ref _mutationEpoch);
            if (_cache.TryGetValue(key, out var cached) &&
                cached.Epoch == epoch &&
                Environment.TickCount64 < cached.ExpiresAtTick64)
            {
                return cached.JsonBytes;
            }

            Task<byte[]> sharedTask;
            lock (_flightLock)
            {
                epoch = Interlocked.Read(ref _mutationEpoch);
                if (_cache.TryGetValue(key, out cached) &&
                    cached.Epoch == epoch &&
                    Environment.TickCount64 < cached.ExpiresAtTick64)
                {
                    return cached.JsonBytes;
                }

                if (_inFlight.TryGetValue(key, out var existingFlight) &&
                    existingFlight.Epoch == epoch &&
                    !existingFlight.Task.IsCompleted)
                {
                    sharedTask = existingFlight.Task;
                }
                else
                {
                    var newFlight = new FlightState(epoch);
                    var task = Task.Run(() => FetchAndPopulateAsync(key, epoch, newFlight));
                    newFlight.Task = task;
                    _inFlight[key] = newFlight;
                    sharedTask = task;
                }
            }

            // A kliens megszakadása csak a saját várakozását állítja le, a közös DB-lekérdezést nem.
            return await sharedTask.WaitAsync(requestAborted);
        }

        private async Task<byte[]> FetchAndPopulateAsync(string key, long epoch, FlightState flight)
        {
            using var cts = new CancellationTokenSource(QueryTimeout);
            try
            {
                using var scope = _scopeFactory.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

                byte[] bytes;
                switch (key)
                {
                    case "Tournaments":
                        try
                        {
                            var tournaments = await db.Tournaments.AsNoTracking().ToListAsync(cts.Token);
                            bytes = JsonSerializer.SerializeToUtf8Bytes(tournaments, _jsonOptions);
                        }
                        catch (Exception ex)
                        {
                            Console.WriteLine("Hiba a versenyek lekérésekor: " + ex.Message);
                            return EmptyJsonArrayBytes;
                        }
                        break;

                    case "Categories":
                        var categories = await db.Categories.AsNoTracking().ToListAsync(cts.Token);
                        bytes = JsonSerializer.SerializeToUtf8Bytes(categories, _jsonOptions);
                        break;

                    case "Tatamis":
                        var tatamis = await db.Tatamis.AsNoTracking().ToListAsync(cts.Token);
                        bytes = JsonSerializer.SerializeToUtf8Bytes(tatamis, _jsonOptions);
                        break;

                    case "Competitors":
                        var competitors = await db.Competitors.AsNoTracking().ToListAsync(cts.Token);
                        bytes = JsonSerializer.SerializeToUtf8Bytes(competitors, _jsonOptions);
                        break;

                    case "Registrations":
                        var registrations = await db.Registrations
                            .AsNoTracking()
                            .Include(r => r.Competitor)
                            .Include(r => r.Category)
                            .ToListAsync(cts.Token);
                        bytes = JsonSerializer.SerializeToUtf8Bytes(registrations, _jsonOptions);
                        break;

                    case "Matches":
                        var matches = await db.Matches
                            .AsNoTracking()
                            .Include(m => m.Category)
                            .Include(m => m.Tatami)
                            .Include(m => m.Competitor1)
                            .Include(m => m.Competitor2)
                            .ToListAsync(cts.Token);
                        bytes = JsonSerializer.SerializeToUtf8Bytes(matches, _jsonOptions);
                        break;

                    default:
                        throw new ArgumentOutOfRangeException(nameof(key), key, "Ismeretlen publikus gyorsítótár-kulcs.");
                }

                lock (_flightLock)
                {
                    if (Interlocked.Read(ref _mutationEpoch) == epoch)
                    {
                        _cache[key] = new CacheEntry(
                            bytes,
                            epoch,
                            Environment.TickCount64 + (long)CacheTtl.TotalMilliseconds);
                    }
                }

                return bytes;
            }
            finally
            {
                lock (_flightLock)
                {
                    if (_inFlight.TryGetValue(key, out var current) && ReferenceEquals(current, flight))
                    {
                        _inFlight.Remove(key);
                    }
                }
            }
        }
    }
}
