namespace Nexus.App.Services;

// Command acceptance never changes reported power state.
public sealed class DeviceControlState(Func<DateTimeOffset>? clock = null)
{
    private readonly Func<DateTimeOffset> _clock = clock ?? (() => DateTimeOffset.UtcNow);
    private bool? _ps5On;
    private bool? _goveeOn;
    private long? _ps5UpdatedAt;
    public long? GoveeUpdatedAt { get; private set; }

    public bool? Ps5On => Fresh(_ps5On, _ps5UpdatedAt, 15_000);
    public bool? GoveeOn => Fresh(_goveeOn, GoveeUpdatedAt);
    public bool BothOn => Ps5On == true && GoveeOn == true;
    public bool ShouldStartPs5 => Ps5On == false;
    public bool ShouldTurnOnGovee => GoveeOn == false;
    public bool AllKnown => Ps5On.HasValue && GoveeOn.HasValue;
    public bool StandbyAvailable { get; set; }
    private DateTimeOffset _cooldownDeadline;
    public int CooldownSeconds => Math.Max(0, (int)Math.Ceiling((_cooldownDeadline - _clock()).TotalSeconds));
    public void UpdateCooldown(long remainingMs) => _cooldownDeadline = _clock().AddMilliseconds(Math.Clamp(remainingMs, 0, 20_000));
    public string CooldownText => $"PS5 kan startas om {CooldownSeconds} s";
    public string Ps5ButtonText => Ps5On == true ? "Stäng av PS5" : "Starta PS5";
    public string GoveeButtonText => GoveeOn switch
    {
        true => "Släck lamporna",
        false => "Tänd lamporna",
        _ => "Uppdatera"
    };

    public string GamingButtonText => BothOn ? "Stäng av Gaming Mode" : "Aktivera Gaming Mode";

    public string GamingStatusText => (Ps5On, GoveeOn) switch
    {
        (true, true) => "Aktivt",
        (false, false) => "Inaktivt",
        (true, false) or (false, true) => "Delvis aktivt",
        _ => "—"
    };

    public void UpdatePs5(bool? on, long? updatedAt) => (_ps5On, _ps5UpdatedAt) = (on, updatedAt);
    public void UpdateGovee(bool? on, long? updatedAt) => (_goveeOn, GoveeUpdatedAt) = (on, updatedAt);

    public bool ConfirmsGovee(bool target, long previousReport, long submittedAt) =>
        GoveeOn == target && GoveeUpdatedAt > previousReport && GoveeUpdatedAt >= submittedAt;

    public static string StatusText(bool? on) => on switch { true => "På", false => "Av", _ => "Okänd" };

    private bool? Fresh(bool? on, long? updatedAt, long maximumAge = 30_000)
    {
        if (updatedAt is not long timestamp) return null;
        long age = _clock().ToUnixTimeMilliseconds() - timestamp;
        return age >= 0 && age <= maximumAge ? on : null;
    }
}
