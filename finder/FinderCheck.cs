namespace MelloRoos.Finder;

public static class FinderCheck
{
    public static int Run()
    {
        var root = Directory.CreateTempSubdirectory("mr-finder-check-");
        try
        {
            Write(root.FullName, "CFD 1", "CFD 1, RMA.pdf");
            Write(root.FullName, "CFD 1", "_old RMA.pdf");
            Write(root.FullName, "CFD 1", "boundary map.pdf");
            Write(root.FullName, "CFD 1/nested", "extra RMA.pdf");
            Write(root.FullName, "CFD 1/_draft", "hidden RMA.pdf");
            Write(root.FullName, "CFD 2", "Series 2010.pdf");
            Write(root.FullName, "_CFD 3", "CFD 3, RMA.pdf");
            Write(root.FullName, "Other", "stray RMA.pdf");
            Write(root.FullName, "CFDs", "not a district RMA.pdf");
            Write(root.FullName, "CFD 5", "CFD 5, SARMA.pdf");
            Write(root.FullName, "CFD 5", "CFD 5, FARMA.PDF");

            var scan = ActiveRmaFinder.Scan(root.FullName);
            var names = scan.Files.Select(h => h.Name).ToArray();
            var expected = new[] { "CFD 1, RMA.pdf", "extra RMA.pdf", "CFD 5, SARMA.pdf", "CFD 5, FARMA.PDF" };
            if (!SameSet(expected, names))
            {
                Console.Error.WriteLine("Files expected " + string.Join(" | ", expected));
                Console.Error.WriteLine("Files got      " + string.Join(" | ", names));
                return 1;
            }

            var nested = scan.Files.Single(h => h.Name == "extra RMA.pdf");
            if (!nested.CfdFolder.Replace('\\', '/').EndsWith("CFD 1", StringComparison.Ordinal))
            {
                Console.Error.WriteLine("Nested file CFD folder: " + nested.CfdFolder);
                return 1;
            }

            var missing = scan.MissingFolders.Select(f => f.Name).ToArray();
            if (!SameSet(["CFD 2"], missing))
            {
                Console.Error.WriteLine("Missing expected CFD 2");
                Console.Error.WriteLine("Missing got " + string.Join(" | ", missing));
                return 1;
            }

            var picked = Path.Combine(root.FullName, "CFD 2");
            var one = ActiveRmaFinder.Scan(picked);
            if (one.Files.Count != 0 || one.MissingFolders.Count != 1 || one.MissingFolders[0].Name != "CFD 2")
            {
                Console.Error.WriteLine("Scanning a CFD folder with no RMA.pdf should flag that folder.");
                return 1;
            }

            Console.WriteLine($"check ok ({scan.Files.Count} files, {scan.MissingFolders.Count} flagged)");
            return 0;
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    private static void Write(string root, string folder, string name)
    {
        var dir = Path.Combine(root, folder.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, name), "x");
    }

    private static bool SameSet(IEnumerable<string> expected, IEnumerable<string> actual) =>
        expected.OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
            .SequenceEqual(actual.OrderBy(n => n, StringComparer.OrdinalIgnoreCase));
}
