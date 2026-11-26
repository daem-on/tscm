package main

import (
	"flag"
	"fmt"
	"os"

	"tscm-mapper/internal/macro"
	"tscm-mapper/internal/protocol"
)

func main() {
	logTransforms := flag.Bool("logTransforms", false, "write transformed outputs to <pid>.mapped.md")
	flag.Parse()

	server := protocol.NewServer(macro.Transform, *logTransforms)
	if err := server.Serve(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
