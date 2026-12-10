namespace MelloRoos.Finder;

public sealed record ActiveRmaHit(
    string Name,
    string RelativePath,
    string FullPath,
    string CfdFolder,
    long Bytes,
    DateTimeOffset Modified);

public sealed record MissingRmaFolder(string Name, string RelativePath, string FullPath);

public sealed record ActiveRmaScan(
    IReadOnlyList<ActiveRmaHit> Files,
    IReadOnlyList<MissingRmaFolder> MissingFolders);

public static class ActiveRmaFinder
{
    /// <summary>
    /// A PDF whose name ends in RMA.pdf, and does not begin with '_'.
    /// FARMA.pdf and SARMA.pdf match. The file is not opened.
    /// </summary>
    public static bool IsActiveRmaFileName(string fileName)
    {
        var name = Path.GetFileName(fileName);
        if (name.StartsWith('_'))
            return false;
        return name.EndsWith("RMA.pdf", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// A CFD folder is a directory named "CFD" or "CFD" plus a non-letter
    /// (so "CFD 2001-1" counts and "CFDs" does not). A leading '_' marks it inactive.
    /// </summary>
    public static bool IsActiveCfdFolderName(string folderName)
    {
        var name = Path.GetFileName(folderName);
        if (name.Length == 0 || name.StartsWith('_'))
            return false;
        if (!name.StartsWith("CFD", StringComparison.OrdinalIgnoreCase))
            return false;
        return name.Length == 3 || !char.IsLetter(name[3]);
    }

    public static ActiveRmaScan Scan(string folder)
    {
        var root = Path.GetFullPath(folder);
        if (!Directory.Exists(root))
            throw new DirectoryNotFoundException(root);

        var cfdFolders = new List<string>();
        CollectCfdFolders(root, cfdFolders);

        var hits = new List<ActiveRmaHit>();
        foreach (var full in EnumerateFiles(root))
        {
            var name = Path.GetFileName(full);
            if (!IsActiveRmaFileName(name))
                continue;

            var cfd = NearestCfdFolder(full, cfdFolders);
            if (cfd is null)
                continue;

            var info = new FileInfo(full);
            hits.Add(new ActiveRmaHit(
                name,
                Path.GetRelativePath(root, full),
                info.FullName,
                DisplayRelative(root, cfd),
                info.Length,
                new DateTimeOffset(info.LastWriteTimeUtc, TimeSpan.Zero)));
        }

        hits.Sort((a, b) => string.Compare(a.RelativePath, b.RelativePath, StringComparison.OrdinalIgnoreCase));

        var missing = new List<MissingRmaFolder>();
        foreach (var cfd in cfdFolders)
        {
            var hasRma = hits.Any(hit => IsInside(cfd, hit.FullPath));
            if (hasRma)
                continue;
            missing.Add(new MissingRmaFolder(
                Path.GetFileName(cfd),
                DisplayRelative(root, cfd),
                cfd));
        }

        missing.Sort((a, b) => string.Compare(a.RelativePath, b.RelativePath, StringComparison.OrdinalIgnoreCase));
        return new ActiveRmaScan(hits, missing);
    }

    private static void CollectCfdFolders(string directory, List<string> found)
    {
        if (IsActiveCfdFolderName(Path.GetFileName(directory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))))
            found.Add(directory);

        IEnumerable<string> subs;
        try
        {
            subs = Directory.EnumerateDirectories(directory);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return;
        }

        foreach (var sub in subs)
        {
            if (Path.GetFileName(sub).StartsWith('_'))
                continue;
            if ((File.GetAttributes(sub) & FileAttributes.ReparsePoint) != 0)
                continue;
            CollectCfdFolders(sub, found);
        }
    }

    private static IEnumerable<string> EnumerateFiles(string directory)
    {
        IEnumerable<string> files;
        try
        {
            files = Directory.EnumerateFiles(directory);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            yield break;
        }

        foreach (var file in files)
            yield return file;

        IEnumerable<string> subs;
        try
        {
            subs = Directory.EnumerateDirectories(directory);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            yield break;
        }

        foreach (var sub in subs)
        {
            var name = Path.GetFileName(sub);
            if (name.StartsWith('_'))
                continue;
            var info = new DirectoryInfo(sub);
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                continue;
            foreach (var file in EnumerateFiles(sub))
                yield return file;
        }
    }

    private static string? NearestCfdFolder(string file, IReadOnlyList<string> cfdFolders)
    {
        string? nearest = null;
        foreach (var cfd in cfdFolders)
        {
            if (!IsInside(cfd, file))
                continue;
            if (nearest is null || cfd.Length > nearest.Length)
                nearest = cfd;
        }
        return nearest;
    }

    private static bool IsInside(string folder, string path)
    {
        var relative = Path.GetRelativePath(folder, path);
        return relative != path
            && !relative.StartsWith("..", StringComparison.Ordinal)
            && !Path.IsPathRooted(relative);
    }

    private static string DisplayRelative(string root, string path)
    {
        var relative = Path.GetRelativePath(root, path);
        return relative == "." ? "" : relative;
    }
}
