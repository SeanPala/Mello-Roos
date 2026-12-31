using System.Text.Json;
using static MelloRoos.Web.BamlCfdReviewRunner;

namespace MelloRoos.Web.History;

// Only server code chooses the compiled operation. All editable text, including
// prompt examples and model identifiers, travels as JSON data in a private file.
internal static class WorkflowBaml
{
    internal static async Task<string> InvokeAsync(string function, object args, string? key, CancellationToken ct)
    {
        var directory = Directory.CreateTempSubdirectory("mr-cfd-operation-");
        try
        {
            var input = Path.Combine(directory.FullName,"args.json");
            await File.WriteAllTextAsync(input,HistoryStore.Encode(args),ct);
            var executable = Path.Combine(AppContext.BaseDirectory,"workflow-tools");
            List<string> cli = [];
            if (File.Exists(executable)) cli.Add(function);
            else
            {
                CopyBamlProject(directory.FullName);
                executable = ResolveBamlExecutable();
                cli.AddRange(["run",function,"--agent-skill-check","off","--output-format","json","--"]);
            }
            cli.AddRange(["--json-args","@"+input]);
            if (cli[0] != "run") cli.AddRange(["--output-format","json"]);
            var offline = function is "PreviewConfigured" or "ReplayConfigured";
            var raw = await RunAsync(executable,cli,directory.FullName,key,
                offline ? TimeSpan.FromSeconds(45) : TimeSpan.FromMinutes(15),ct,offline:offline);
            if (!string.IsNullOrEmpty(key) && raw.Contains(key,StringComparison.Ordinal))
                throw new InvalidOperationException("The response contains a credential.");
            return raw;
        }
        finally { directory.Delete(true); }
    }

    internal static async Task<(string Value,JsonElement? Usage)> Metered(string function,object args,
        string? key,CancellationToken ct)
    {
        var reply = HistoryStore.Decode<JsonElement>(await InvokeAsync(function,args,key,ct));
        return (reply.GetProperty("value").GetRawText(),reply.GetProperty("usage"));
    }
}
