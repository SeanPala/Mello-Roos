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

    public ReviewRun(CancellationToken lifetime, bool background)
    {
        Background = background;
        linked = CancellationTokenSource.CreateLinkedTokenSource(lifetime, stopped.Token, deadline.Token);
    }

    public bool Background { get; }
    public volatile bool Collected;
    public bool Started { get; private set; }
    private DateTimeOffset expires = DateTimeOffset.MaxValue;
    public bool Expired { get { lock (steps) return DateTimeOffset.UtcNow >= expires; } }
    private IResult? result;
    public IResult? Result { get { lock (steps) return result; } }

    // The request owns staging. Only the independent PDF snapshot crosses this boundary.
    public void Start(Func<Task<IResult>> work)
    {
        using (ExecutionContext.SuppressFlow())
        {
            _ = Task.Run(async () =>
            {
                var outcome = await work();
                lock (steps)
                {
                    clock.Stop();
                    result = outcome;
                    expires = DateTimeOffset.UtcNow.AddHours(1);
                }
                Dispose();
            });
        }
        Started = true;
    }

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
                finished = result is not null,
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
