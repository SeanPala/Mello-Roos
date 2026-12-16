namespace MelloRoos.Web;

internal sealed class ServerRmaLibrary
{
    private readonly string root;

    public ServerRmaLibrary(string root)
    {
        this.root = Path.GetFullPath(root);
        if (!Directory.Exists(this.root) || new DirectoryInfo(this.root).LinkTarget is not null)
            throw new InvalidOperationException("The RMA library root must be an existing directory, not a symbolic link.");
    }

    public LibraryEntry[] List(string relativeDirectory)
    {
        var directory = Resolve(relativeDirectory, directory: true);
        return Directory.EnumerateFileSystemEntries(directory)
            .Select(path => new FileInfo(path))
            .Where(info => !info.Name.StartsWith('_') && info.LinkTarget is null)
            .Select(info => new LibraryEntry(
                Path.GetRelativePath(root, info.FullName).Replace('\\', '/'),
                info.Name, (info.Attributes & FileAttributes.Directory) != 0))
            .Where(entry => entry.IsDirectory || entry.Name.EndsWith("RMA.pdf", StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(entry => entry.IsDirectory)
            .ThenBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase)
            .ToArray();
    }

    public FileInfo Pdf(string relativePath)
    {
        var path = Resolve(relativePath, directory: false);
        var file = new FileInfo(path);
        if (!file.Exists || !file.Name.EndsWith("RMA.pdf", StringComparison.OrdinalIgnoreCase))
            throw new FileNotFoundException("The selected RMA PDF is unavailable.");
        return file;
    }

    private string Resolve(string relativePath, bool directory)
    {
        if (Path.IsPathRooted(relativePath) || relativePath.Contains('\\'))
            throw new ArgumentException("Select a path inside the RMA library.");
        string[] parts = relativePath.Length == 0 ? [] : relativePath.Split('/');
        if (parts.Any(part => part.Length == 0 || part is "." or ".." || part.StartsWith('_')
            || part.Contains(':') || part.Any(char.IsControl)))
            throw new ArgumentException("Select a path inside the RMA library.");
        var current = root;
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            var info = new FileInfo(current);
            if (info.LinkTarget is not null)
                throw new ArgumentException("Symbolic links cannot be opened from the RMA library.");
        }
        if (directory && !Directory.Exists(current))
            throw new DirectoryNotFoundException("The selected library folder is unavailable.");
        return current;
    }
}

internal sealed record LibraryEntry(string RelativePath, string Name, bool IsDirectory);
