package main

import (
	"bufio"
	"flag"
	"fmt"
	"io"
	"os"

	"tscm-mapper/internal/macro"
	"tscm-mapper/internal/protocol"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: tscm <serve|transform> [flags]")
		os.Exit(1)
	}

	switch os.Args[1] {
	case "serve":
		fs := flag.NewFlagSet("serve", flag.ExitOnError)
		logTransforms := fs.Bool("logTransforms", false, "write transformed outputs to <pid>.mapped.md")
		_ = fs.Parse(os.Args[2:])

		server := protocol.NewServer(macro.Transform, *logTransforms)
		if err := server.Serve(os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "transform":
		fs := flag.NewFlagSet("transform", flag.ExitOnError)
		utf16Flag := fs.Bool("utf16", false, "use utf16 encoding")
		_ = fs.Parse(os.Args[2:])

		writer := bufio.NewWriter(os.Stdout)

		content, err := io.ReadAll(os.Stdin)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}

		positionEncoding := protocol.PositionEncodingUTF8
		if *utf16Flag {
			positionEncoding = protocol.PositionEncodingUTF16
		}
		result := macro.Transform(string(content), positionEncoding, protocol.TransformOptions{})
		for _, diagnostic := range result.Diagnostics {
			fmt.Fprintln(os.Stderr, diagnostic.Code, diagnostic.MessageText)
		}
		_, _ = writer.WriteString(result.Text)
		_ = writer.Flush()
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\nusage: tscm <serve|transform> [flags]\n", os.Args[1])
		os.Exit(1)
	}
}
