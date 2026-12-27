using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.WebAssembly.Hosting;
using Nexus.App;
using Nexus.App.Services;

var builder = WebAssemblyHostBuilder.CreateDefault(args);

builder.RootComponents.Add<App>("#app");
builder.RootComponents.Add<HeadOutlet>("head::after");

// Samma adress som NEXUS-appen
var apiBaseUrl = new Uri(
    new Uri(builder.HostEnvironment.BaseAddress),
    builder.Configuration["NexusApi:BaseUrl"] ?? "/"
);

// HTTP-klient för Blazor
builder.Services.AddScoped(sp => new HttpClient
{
    BaseAddress = new Uri(builder.HostEnvironment.BaseAddress)
});

// HTTP-klient för NEXUS API
builder.Services.AddScoped<NexusApiService>(sp =>
    new NexusApiService(new HttpClient
    {
        BaseAddress = apiBaseUrl
    }));

await builder.Build().RunAsync();