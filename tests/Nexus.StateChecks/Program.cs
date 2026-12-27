using Nexus.App.Services;

var now = DateTimeOffset.UtcNow;
int checks = 0;
void Check(bool condition, string description)
{
    if (!condition) throw new Exception(description);
    checks++;
}

var state = new DeviceControlState(() => now);
Check(state.Ps5On is null && state.GoveeOn is null, "Initial status must be unknown.");
Check(!state.BothOn, "Unknown devices must not activate Gaming Mode.");
Check(state.Ps5ButtonText == "Starta PS5", "Unknown PS5 keeps explicit startup available.");

foreach (bool? ps5 in new bool?[] { null, false, true })
foreach (bool? govee in new bool?[] { null, false, true })
{
    long timestamp = now.ToUnixTimeMilliseconds();
    state.UpdatePs5(ps5, timestamp);
    state.UpdateGovee(govee, timestamp);
    Check(state.BothOn == (ps5 == true && govee == true), "Only two confirmed ON reports activate Gaming Mode.");
    Check(state.ShouldStartPs5 == (ps5 == false), "Do not start a confirmed ON PS5.");
    Check(state.ShouldTurnOnGovee == (govee == false), "Do not turn on confirmed ON lights.");
    Check(state.Ps5ButtonText == (ps5 == true ? "Stäng av PS5" : "Starta PS5"), "PS5 label follows reports.");
    Check(state.GoveeButtonText == (govee is null ? "Uppdatera" : govee == true ? "Släck lamporna" : "Tänd lamporna"), "Govee label follows confirmed reports; unknown requests status.");
}

state.UpdatePs5(true, now.ToUnixTimeMilliseconds());
state.UpdateGovee(false, now.ToUnixTimeMilliseconds());
Check(state.GamingButtonText == "Aktivera Gaming Mode", "Mixed state starts only lighting.");
Check(state.GamingStatusText.StartsWith("Delvis aktiv"), "Mixed known status is partially active.");
state.UpdatePs5(false, now.ToUnixTimeMilliseconds());
state.UpdateGovee(true, now.ToUnixTimeMilliseconds());
Check(state.GamingButtonText == "Aktivera Gaming Mode", "Mixed state starts only PS5.");
state.UpdatePs5(false, now.ToUnixTimeMilliseconds());
state.UpdateGovee(false, now.ToUnixTimeMilliseconds());
Check(state.GamingButtonText == "Aktivera Gaming Mode", "Both OFF activates Gaming Mode.");
state.UpdatePs5(true, now.ToUnixTimeMilliseconds());
state.UpdateGovee(true, now.ToUnixTimeMilliseconds());
Check(state.GamingButtonText == "Stäng av Gaming Mode", "Both ON prepares the future OFF label.");

long before = now.ToUnixTimeMilliseconds();
Check(!state.ConfirmsGovee(true, before, before), "A pre-existing ON report cannot confirm a new command.");
now = now.AddMilliseconds(10);
state.UpdateGovee(false, now.ToUnixTimeMilliseconds());
Check(!state.ConfirmsGovee(true, before, before + 1), "A wrong-state report cannot confirm ON.");
state.UpdateGovee(true, now.ToUnixTimeMilliseconds());
Check(state.ConfirmsGovee(true, before, before + 1), "A fresh matching report after submission confirms ON.");
Check(!state.ConfirmsGovee(true, before - 10, before + 20), "A report before submission is not confirmation.");
now = now.AddMilliseconds(30_001);
Check(state.Ps5On is null && state.GoveeOn is null, "Both reports expire to unknown.");
Check(!state.BothOn, "Expired reports must not leave Gaming Mode active.");
Check(!state.ConfirmsGovee(true, before, before), "Expired telemetry cannot confirm a command.");
state.UpdatePs5(true, null);
Check(state.Ps5On is null, "A report without a timestamp is unknown.");
state.UpdateGovee(true, now.AddMinutes(1).ToUnixTimeMilliseconds());
Check(state.GoveeOn is null, "Future-dated reports must not be trusted.");
state.UpdateCooldown(20_000);
Check(state.CooldownSeconds == 20, "Cooldown starts at twenty seconds.");
now = now.AddSeconds(7);
Check(state.CooldownSeconds == 13, "Both controls share the same deadline.");
now = now.AddSeconds(13);
Check(state.CooldownSeconds == 0, "Cooldown expires without another report.");
state.UpdatePs5(null, null);
Check(!state.ShouldStartPs5 && !state.AllKnown, "Unknown is never a missing OFF device.");
Console.WriteLine($"Passed {checks} device-state checks.");
