using System.Diagnostics;

namespace MelloRoos.Web;

public sealed record ReviewStep(string Step, long StartedMs, int LimitSeconds);

internal sealed class ReviewRun : IDisposable
{
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly List<ReviewStep> steps = [];
    private readonly CancellationTokenSource stopped = new();
    private readonly CancellationTokenSource deadline = new();
    private readonly CancellationTokenSource linked;

    public ReviewRun(CancellationToken disconnected) => linked = CancellationTokenSource.CreateLinkedTokenSource(
        disconnected, stopped.Token, deadline.Token);

    public CancellationToken Token => linked.Token;
    public bool TimedOut => deadline.IsCancellationRequested;
    public ReviewStep Current { get { lock (steps) return steps[^1]; } }
    public ReviewStep[] History { get { lock (steps) return steps.ToArray(); } }

    public void Report(string step) => Begin(step, 120);

    public void Begin(string step, int seconds)
    {
        lock (steps)
        {
            Token.ThrowIfCancellationRequested();
            steps.Add(new(step, clock.ElapsedMilliseconds, seconds));
            deadline.CancelAfter(TimeSpan.FromSeconds(seconds));
        }
    }

    public object Snapshot(int after)
    {
        lock (steps)
            return new
            {
                steps[^1].Step,
                elapsedMs = clock.ElapsedMilliseconds,
                history = steps.Skip(after).ToArray()
            };
    }

    public void Stop()
    {
        try { stopped.Cancel(); }
        catch (ObjectDisposedException) { /* Already finished. */ }
    }

    public void Dispose()
    {
        linked.Dispose();
        deadline.Dispose();
        stopped.Dispose();
    }
}
