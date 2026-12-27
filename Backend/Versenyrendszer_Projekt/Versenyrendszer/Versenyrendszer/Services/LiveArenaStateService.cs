using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.AspNetCore.SignalR;
using Versenyrendszer.Hubs;

namespace Versenyrendszer.Services
{
    public class LiveArenaStateService : IDisposable
    {
        private const int DataChangeDebounceMs = 300;
        private const int DataChangeMaxWaitMs = 1500;

        private readonly object _sync = new();
        private readonly object _diskSync = new();
        private readonly string _storageFilePath;
        private readonly IHubContext<LiveArenaHub> _hubContext;
        private readonly Timer _dataChangeTimer;

        private long _version = 1;
        private long _dataVersion = 1;
        private string? _latestTatamiKey = null;
        private long _firstPendingDataChangeTick = 0;
        private string? _pendingDataChangeSource = null;
        private long _lastSavedVersion = 0;
        private int _persistWorkerRunning = 0;
        private int _disposed = 0;

        // Kulcs: tatami azonosító (pl. "1", "2", "3" vagy "default")
        private readonly Dictionary<string, JsonObject> _tatamiStates = new(StringComparer.OrdinalIgnoreCase);

        // Megosztott állapotok külön gépek között (kataEredmenyek, kataDontoMeccsIdk, kumiteReszletek, tatamiNevezesLezarva, versenyAdatMap)
        private JsonObject _sharedState = new();

        // Élő Server-Sent Events (SSE) feliratkozók (0 külső CDN függőséggel működő valós idejű csatorna)
        private readonly ConcurrentDictionary<Guid, Channel<string>> _sseClients = new();

        public LiveArenaStateService(IWebHostEnvironment env, IHubContext<LiveArenaHub> hubContext)
        {
            _hubContext = hubContext;
            var appDataDir = Path.Combine(env.ContentRootPath, "App_Data");
            Directory.CreateDirectory(appDataDir);
            _storageFilePath = Path.Combine(appDataDir, "live_arena_state.json");
            _dataChangeTimer = new Timer(OnDataChangeTimerElapsed, null, Timeout.Infinite, Timeout.Infinite);
            LoadPersistedState();
        }

        private void LoadPersistedState()
        {
            try
            {
                if (!File.Exists(_storageFilePath)) return;
                var raw = File.ReadAllText(_storageFilePath);
                if (string.IsNullOrWhiteSpace(raw)) return;

                var parsed = JsonNode.Parse(raw) as JsonObject;
                if (parsed == null) return;

                lock (_sync)
                {
                    if (parsed["shared"] is JsonObject sharedObj)
                    {
                        _sharedState = sharedObj.DeepClone().AsObject();
                    }
                    if (parsed["tatamik"] is JsonObject tatamikObj)
                    {
                        foreach (var kv in tatamikObj)
                        {
                            if (kv.Value is JsonObject tObj)
                            {
                                _tatamiStates[kv.Key] = tObj.DeepClone().AsObject();
                            }
                        }
                    }
                    _latestTatamiKey = parsed["latestTatamiKey"]?.GetValue<string>();
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("[LiveArenaState] Állapot betöltési figyelmeztetés: " + ex.Message);
            }
        }

        private (long Version, JsonObject RootSnapshot) CapturePersistedRootSnapshot()
        {
            lock (_sync)
            {
                var root = new JsonObject
                {
                    ["latestTatamiKey"] = _latestTatamiKey,
                    ["shared"] = _sharedState.DeepClone()
                };

                var tatamikObj = new JsonObject();
                foreach (var kv in _tatamiStates)
                {
                    tatamikObj[kv.Key] = kv.Value.DeepClone();
                }
                root["tatamik"] = tatamikObj;

                return (_version, root);
            }
        }

        private bool FlushPersistStateSync()
        {
            var (ver, root) = CapturePersistedRootSnapshot();
            lock (_diskSync)
            {
                if (ver < Interlocked.Read(ref _lastSavedVersion)) return true;
                try
                {
                    var tmpPath = _storageFilePath + ".tmp";
                    File.WriteAllText(tmpPath, root.ToJsonString(new JsonSerializerOptions { WriteIndented = false }));
                    AuthService.TryRestrictFilePermissions(tmpPath);
                    File.Move(tmpPath, _storageFilePath, overwrite: true);
                    AuthService.TryRestrictFilePermissions(_storageFilePath);
                    Interlocked.Exchange(ref _lastSavedVersion, ver);
                    return true;
                }
                catch (Exception ex)
                {
                    Console.WriteLine("[LiveArenaState] Állapot mentési figyelmeztetés: " + ex.Message);
                    return false;
                }
            }
        }

        private void SchedulePersistState()
        {
            if (Interlocked.CompareExchange(ref _persistWorkerRunning, 1, 0) != 0)
            {
                return;
            }

            _ = Task.Run(() =>
            {
                try
                {
                    while (true)
                    {
                        bool ok = FlushPersistStateSync();
                        if (!ok) break;
                        long curVer;
                        lock (_sync)
                        {
                            curVer = _version;
                        }
                        if (curVer <= Interlocked.Read(ref _lastSavedVersion))
                        {
                            break;
                        }
                    }
                }
                finally
                {
                    Interlocked.Exchange(ref _persistWorkerRunning, 0);
                    if (CurrentVersion > Interlocked.Read(ref _lastSavedVersion) &&
                        Interlocked.CompareExchange(ref _persistWorkerRunning, 1, 0) == 0)
                    {
                        _ = Task.Run(() =>
                        {
                            try
                            {
                                FlushPersistStateSync();
                            }
                            finally
                            {
                                Interlocked.Exchange(ref _persistWorkerRunning, 0);
                            }
                        });
                    }
                }
            });
        }

        public long CurrentVersion
        {
            get { lock (_sync) return _version; }
        }

        private static JsonObject FilterExtraAdatok(JsonObject extraObj, bool includeBirthDate)
        {
            if (includeBirthDate)
            {
                return extraObj.DeepClone().AsObject();
            }

            var redacted = new JsonObject();
            foreach (var kv in extraObj)
            {
                if (kv.Value is JsonObject rec)
                {
                    var safeRec = new JsonObject();
                    if (rec["gender"] != null)
                    {
                        safeRec["gender"] = rec["gender"]?.DeepClone();
                    }
                    safeRec["birthDate"] = "";
                    redacted[kv.Key] = safeRec;
                }
            }
            return redacted;
        }

        private static JsonObject FilterSharedStateForCaller(JsonObject rawShared, AuthService.VerifiedCaller? caller)
        {
            var effective = caller ?? AuthService.VerifiedCaller.Anonymous;
            var filtered = new JsonObject();

            foreach (var kv in rawShared)
            {
                if (string.Equals(kv.Key, "tatamiKlubSablonok_v1", StringComparison.Ordinal))
                {
                    if (!effective.Valid)
                    {
                        continue;
                    }

                    if (effective.Role == "ADMIN" || effective.Role == "JUDGE")
                    {
                        filtered[kv.Key] = kv.Value?.DeepClone();
                    }
                    else if (effective.Role == "COACH" && kv.Value is JsonObject rosterMap)
                    {
                        var clubKey = (effective.Club ?? string.Empty).Trim().ToLowerInvariant();
                        var scopedMap = new JsonObject();
                        if (!string.IsNullOrEmpty(clubKey))
                        {
                            foreach (var rkv in rosterMap)
                            {
                                if (string.Equals(rkv.Key.Trim(), clubKey, StringComparison.OrdinalIgnoreCase))
                                {
                                    scopedMap[rkv.Key] = rkv.Value?.DeepClone();
                                }
                            }
                        }
                        filtered[kv.Key] = scopedMap;
                    }
                    continue;
                }

                if (string.Equals(kv.Key, "versenyzoExtraAdatok", StringComparison.Ordinal) && kv.Value is JsonObject extraObj)
                {
                    filtered[kv.Key] = FilterExtraAdatok(extraObj, effective.Valid);
                    continue;
                }

                filtered[kv.Key] = kv.Value?.DeepClone();
            }

            return filtered;
        }

        public bool IsTournamentRegistrationLocked(int tournamentId)
        {
            lock (_sync)
            {
                string tKey = tournamentId.ToString();
                if (_sharedState["nevezesLezarva"] is JsonObject lockMap &&
                    lockMap[tKey] is JsonValue lockVal &&
                    lockVal.TryGetValue<bool>(out bool isLocked) &&
                    isLocked)
                {
                    return true;
                }

                if (_sharedState["versenyBeallitasok"] is JsonObject cfgMap &&
                    cfgMap[tKey] is JsonObject tCfg)
                {
                    bool manualUnlocked = tCfg["manualUnlockedAfterDeadline"] is JsonValue mv &&
                                          mv.TryGetValue<bool>(out bool unlocked) &&
                                          unlocked;
                    if (!manualUnlocked &&
                        tCfg["registrationDeadline"] is JsonValue dlVal &&
                        dlVal.TryGetValue<string>(out var dlStr) &&
                        !string.IsNullOrWhiteSpace(dlStr) &&
                        DateTimeOffset.TryParse(dlStr, out var deadline))
                    {
                        if (DateTimeOffset.UtcNow >= deadline.ToUniversalTime())
                        {
                            return true;
                        }
                    }
                }

                return false;
            }
        }

        public int GetEntityTournamentId(string entityType, int entityId)
        {
            lock (_sync)
            {
                int alapId = 1;
                if (_sharedState["versenyAdatMap"] is JsonObject map)
                {
                    if (map["alapVersenyId"] is JsonValue baseVal && baseVal.TryGetValue<int>(out int parsedBase) && parsedBase > 0)
                    {
                        alapId = parsedBase;
                    }
                    if (map[entityType] is JsonObject typeMap &&
                        typeMap[entityId.ToString()] is JsonValue idVal &&
                        idVal.TryGetValue<int>(out int mappedId) &&
                        mappedId > 0)
                    {
                        return mappedId;
                    }
                }
                return alapId;
            }
        }

        public bool TryMergeCoachVersenyAdatMap(JsonObject incomingMap, Func<string, int, bool> isOwnClubEntity)
        {
            if (incomingMap == null) return false;
            long ver;
            JsonObject updatedCopy;

            lock (_sync)
            {
                if (_sharedState["versenyAdatMap"] is not JsonObject existingMap)
                {
                    existingMap = new JsonObject { ["alapVersenyId"] = 1 };
                    _sharedState["versenyAdatMap"] = existingMap;
                }

                foreach (var typeName in new[] { "Competitors", "Registrations" })
                {
                    if (incomingMap[typeName] is not JsonObject incTypeMap) continue;
                    if (existingMap[typeName] is not JsonObject exTypeMap)
                    {
                        exTypeMap = new JsonObject();
                        existingMap[typeName] = exTypeMap;
                    }

                    foreach (var kv in incTypeMap)
                    {
                        if (!int.TryParse(kv.Key, out int entityId) || entityId <= 0) continue;
                        if (exTypeMap[kv.Key] != null) continue; // Nem írhat felül meglévő besorolást!
                        if (kv.Value is JsonValue v && v.TryGetValue<int>(out int tournId) && tournId > 0 && isOwnClubEntity(typeName, entityId))
                        {
                            exTypeMap[kv.Key] = tournId;
                        }
                    }
                }

                _version++;
                ver = _version;
                updatedCopy = existingMap.DeepClone().AsObject();
            }

            SchedulePersistState();

            var evt = new JsonObject
            {
                ["type"] = "shared_updated",
                ["version"] = ver,
                ["key"] = "versenyAdatMap",
                ["value"] = updatedCopy
            };
            BroadcastEvent("shared_updated", evt);
            return true;
        }

        public JsonObject GetSnapshot(long sinceVersion = 0, AuthService.VerifiedCaller? caller = null)
        {
            lock (_sync)
            {
                if (sinceVersion > 0 && sinceVersion >= _version)
                {
                    return new JsonObject
                    {
                        ["changed"] = false,
                        ["version"] = _version,
                        ["dataVersion"] = _dataVersion,
                        ["serverTimeMs"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                    };
                }

                var tatamikCopy = new JsonObject();
                foreach (var kv in _tatamiStates)
                {
                    tatamikCopy[kv.Key] = kv.Value.DeepClone();
                }

                JsonNode? latestNode = null;
                if (!string.IsNullOrEmpty(_latestTatamiKey) && _tatamiStates.TryGetValue(_latestTatamiKey, out var latestObj))
                {
                    latestNode = latestObj.DeepClone();
                }
                else if (_tatamiStates.Count > 0)
                {
                    latestNode = _tatamiStates.Values.Last().DeepClone();
                }

                return new JsonObject
                {
                    ["changed"] = true,
                    ["version"] = _version,
                    ["dataVersion"] = _dataVersion,
                    ["serverTimeMs"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    ["latestTatamiKey"] = _latestTatamiKey,
                    ["latestTatami"] = latestNode,
                    ["tatamik"] = tatamikCopy,
                    ["shared"] = FilterSharedStateForCaller(_sharedState, caller)
                };
            }
        }

        public JsonObject UpdateTatamiState(string tatamiKey, JsonObject statePayload)
        {
            string key = string.IsNullOrWhiteSpace(tatamiKey) ? "default" : tatamiKey.Trim();
            JsonObject storedCopy;
            long ver;

            lock (_sync)
            {
                var cloned = statePayload.DeepClone().AsObject();
                cloned["tatamiKey"] = key;
                cloned["updatedAtMs"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                _tatamiStates[key] = cloned;
                _latestTatamiKey = key;
                _version++;
                ver = _version;
                storedCopy = cloned.DeepClone().AsObject();
            }

            var evt = new JsonObject
            {
                ["type"] = "tatami_updated",
                ["version"] = ver,
                ["tatamiKey"] = key,
                ["tatami"] = storedCopy
            };

            BroadcastEvent("tatami_updated", evt);
            return storedCopy;
        }

        public JsonObject UpdateSharedState(string key, JsonNode? value, bool mergeObject = true)
        {
            if (string.IsNullOrWhiteSpace(key)) return new JsonObject();
            JsonNode? updatedValueCopy;
            long ver;

            lock (_sync)
            {
                if (mergeObject && value is JsonObject incomingObj && _sharedState[key] is JsonObject existingObj)
                {
                    foreach (var prop in incomingObj)
                    {
                        existingObj[prop.Key] = prop.Value?.DeepClone();
                    }
                }
                else
                {
                    _sharedState[key] = value?.DeepClone();
                }

                _version++;
                ver = _version;
                updatedValueCopy = _sharedState[key]?.DeepClone();
            }

            SchedulePersistState();

            if (string.Equals(key, "tatamiKlubSablonok_v1", StringComparison.Ordinal))
            {
                NotifyDatabaseChanged("shared:tatamiKlubSablonok_v1");
                return new JsonObject
                {
                    ["type"] = "shared_updated",
                    ["version"] = ver,
                    ["key"] = key,
                    ["ok"] = true
                };
            }

            JsonNode? broadcastValue = updatedValueCopy;
            if (string.Equals(key, "versenyzoExtraAdatok", StringComparison.Ordinal) && updatedValueCopy is JsonObject extraObj)
            {
                broadcastValue = FilterExtraAdatok(extraObj, includeBirthDate: false);
            }

            var evt = new JsonObject
            {
                ["type"] = "shared_updated",
                ["version"] = ver,
                ["key"] = key,
                ["value"] = broadcastValue
            };

            BroadcastEvent("shared_updated", evt);
            return new JsonObject
            {
                ["type"] = "shared_updated",
                ["version"] = ver,
                ["key"] = key,
                ["value"] = updatedValueCopy?.DeepClone()
            };
        }

        public void NotifyDatabaseChanged(string sourcePath)
        {
            long ver = 0;
            long dVer = 0;
            string? src = null;
            bool flushImmediately = false;

            lock (_sync)
            {
                _version++;
                _dataVersion++;
                _pendingDataChangeSource = sourcePath;

                long nowTick = Environment.TickCount64;
                if (_firstPendingDataChangeTick == 0)
                {
                    _firstPendingDataChangeTick = nowTick;
                }

                long elapsed = nowTick - _firstPendingDataChangeTick;
                if (elapsed >= DataChangeMaxWaitMs)
                {
                    ver = _version;
                    dVer = _dataVersion;
                    src = _pendingDataChangeSource;
                    _firstPendingDataChangeTick = 0;
                    _pendingDataChangeSource = null;
                    if (_disposed == 0)
                    {
                        _dataChangeTimer.Change(Timeout.Infinite, Timeout.Infinite);
                    }
                    flushImmediately = true;
                }
                else if (_disposed == 0)
                {
                    int delay = (int)Math.Min(DataChangeDebounceMs, DataChangeMaxWaitMs - elapsed);
                    _dataChangeTimer.Change(delay, Timeout.Infinite);
                }
            }

            if (flushImmediately)
            {
                BroadcastDataChanged(ver, dVer, src ?? sourcePath);
            }
        }

        private void OnDataChangeTimerElapsed(object? _)
        {
            long ver;
            long dVer;
            string src;

            lock (_sync)
            {
                if (_disposed != 0 || _firstPendingDataChangeTick == 0)
                {
                    return;
                }
                ver = _version;
                dVer = _dataVersion;
                src = _pendingDataChangeSource ?? "batch";
                _firstPendingDataChangeTick = 0;
                _pendingDataChangeSource = null;
            }

            BroadcastDataChanged(ver, dVer, src);
        }

        private void BroadcastDataChanged(long ver, long dVer, string sourcePath)
        {
            var evt = new JsonObject
            {
                ["type"] = "data_changed",
                ["version"] = ver,
                ["dataVersion"] = dVer,
                ["source"] = sourcePath,
                ["serverTimeMs"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            };

            BroadcastEvent("data_changed", evt);
        }

        public void ResetAll()
        {
            long ver;
            long dVer;
            lock (_sync)
            {
                var preservedRoster = _sharedState["tatamiKlubSablonok_v1"]?.DeepClone();
                _tatamiStates.Clear();
                _sharedState = new JsonObject();
                if (preservedRoster != null)
                {
                    _sharedState["tatamiKlubSablonok_v1"] = preservedRoster;
                }
                _latestTatamiKey = null;
                _firstPendingDataChangeTick = 0;
                _pendingDataChangeSource = null;
                if (_disposed == 0)
                {
                    _dataChangeTimer.Change(Timeout.Infinite, Timeout.Infinite);
                }
                _version++;
                _dataVersion++;
                ver = _version;
                dVer = _dataVersion;
            }

            FlushPersistStateSync();

            var evt = new JsonObject
            {
                ["type"] = "reset_all",
                ["version"] = ver,
                ["dataVersion"] = dVer
            };

            BroadcastEvent("reset_all", evt);
        }

        public void Dispose()
        {
            lock (_sync)
            {
                if (_disposed != 0) return;
                _disposed = 1;
                _firstPendingDataChangeTick = 0;
                _pendingDataChangeSource = null;
                _dataChangeTimer.Change(Timeout.Infinite, Timeout.Infinite);
                _dataChangeTimer.Dispose();
            }

            FlushPersistStateSync();
        }

        public (Guid ClientId, ChannelReader<string> Reader) SubscribeSse()
        {
            var id = Guid.NewGuid();
            var channel = Channel.CreateBounded<string>(new BoundedChannelOptions(32)
            {
                FullMode = BoundedChannelFullMode.DropOldest,
                SingleReader = true,
                SingleWriter = false
            });
            _sseClients[id] = channel;
            return (id, channel.Reader);
        }

        public void UnsubscribeSse(Guid clientId)
        {
            if (_sseClients.TryRemove(clientId, out var channel))
            {
                channel.Writer.TryComplete();
            }
        }

        private void BroadcastEvent(string eventName, JsonObject payload)
        {
            string json = payload.ToJsonString();

            foreach (var kv in _sseClients)
            {
                kv.Value.Writer.TryWrite($"event: {eventName}\ndata: {json}\n\n");
            }

            _ = Task.Run(async () =>
            {
                try
                {
                    await _hubContext.Clients.All.SendAsync(eventName, json);
                }
                catch
                {
                    // SignalR kliens lecsatlakozás esetén nincs teendő
                }
            });
        }

        public static List<string> GetLocalLanIpv4Addresses()
        {
            var results = new List<string>();
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                        ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;

                    var desc = (ni.Description + " " + ni.Name).ToLowerInvariant();
                    if (desc.Contains("virtual") || desc.Contains("vmware") || desc.Contains("vbox") || desc.Contains("wsl") || desc.Contains("hyper-v"))
                    {
                        continue;
                    }

                    var ipProps = ni.GetIPProperties();
                    foreach (var ua in ipProps.UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(ua.Address))
                        {
                            var ipStr = ua.Address.ToString();
                            if (!ipStr.StartsWith("169.254.") && !results.Contains(ipStr))
                            {
                                results.Add(ipStr);
                            }
                        }
                    }
                }
            }
            catch
            {
            }
            return results;
        }
    }
}
