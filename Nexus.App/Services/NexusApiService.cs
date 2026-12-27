
using System.Net.Http.Json;

namespace Nexus.App.Services;

public sealed class NexusApiService
{
    private readonly HttpClient _http;

    public NexusApiService(HttpClient httpClient)
    {
        _http = httpClient;
    }

    public async Task<bool> LoginAsync(string password)
    {
        using var response = await _http.PostAsJsonAsync(
            "api/auth/login",
            new { password });

        return response.IsSuccessStatusCode;
    }

    public async Task<bool> IsAuthenticatedAsync()
    {
        var result = await _http.GetFromJsonAsync<AuthStatus>(
            "api/auth/me");

        return result?.Authenticated == true;
    }

    public async Task<bool> StartPs5Async()
    {
        using var response = await _http.PostAsync(
            "api/ps5/start",
            null);

        return response.IsSuccessStatusCode;
    }

    // Tänd Govee (ESP32 ställer automatiskt in blå färg)
    public async Task<bool> TurnOnGoveeAsync()
    {
        using var response = await _http.PostAsync(
            "api/govee/on",
            null);

        return response.IsSuccessStatusCode;
    }

    // Släck Govee
    public async Task<bool> TurnOffGoveeAsync()
    {
        using var response = await _http.PostAsync(
            "api/govee/off",
            null);

        return response.IsSuccessStatusCode;
    }

    // Hämta Govees senast rapporterade status
    public async Task<GoveeStatus> GetGoveeStatusAsync(CancellationToken cancellationToken = default)
    {
        var status = await _http.GetFromJsonAsync<GoveeStatus>(
            "api/govee/status", cancellationToken);

        return status ?? new GoveeStatus();
    }

    public async Task<DeviceStatus> GetPs5StatusAsync(CancellationToken cancellationToken = default)
    {
        return await _http.GetFromJsonAsync<DeviceStatus>(
            "api/ps5/status", cancellationToken) ?? new DeviceStatus();
    }

    public async Task<bool> RequestGoveeStatusAsync()
    {
        using var response = await _http.PostAsync("api/govee/refresh", null);
        return response.IsSuccessStatusCode;
    }

    public async Task<bool> RestPs5Async()
    {
        using var response = await _http.PostAsync("api/ps5/rest", null);
        return response.IsSuccessStatusCode;
    }

    private sealed class AuthStatus
    {
        public bool Authenticated { get; set; }
    }

    public class DeviceStatus
    {
        public bool? On { get; set; }
        public long? UpdatedAt { get; set; }
        public long CooldownRemainingMs { get; set; }
        public bool StandbyAvailable { get; set; }
    }

    public sealed class GoveeStatus : DeviceStatus;
}
