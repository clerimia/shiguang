// shiguang-machine is the Linux systemd client for the v2 Machine protocol.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
)

var version = "dev" // Set with -ldflags '-X main.version=...'.

const usage = `shiguang-machine pair --origin ORIGIN --state-dir DIR [--replace] < code
shiguang-machine run --state-dir DIR --workspace DIR
shiguang-machine doctor --state-dir DIR --workspace DIR
shiguang-machine status|start|stop|restart [--user]
shiguang-machine version`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := cli(ctx, os.Args[1:], os.Stdin); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func cli(ctx context.Context, args []string, in io.Reader) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(io.Discard) // Never log unrecognized input, URLs or codes.
	switch args[0] {
	case "pair":
		state := flags.String("state-dir", "", "")
		origin := flags.String("origin", "", "")
		replace := flags.Bool("replace", false, "")
		if flags.Parse(args[1:]) != nil || flags.NArg() != 0 || *state == "" || *origin == "" {
			return errors.New(usage)
		}
		return pair(ctx, *state, *origin, *replace, in)
	case "run", "doctor":
		state := flags.String("state-dir", "", "")
		workspace := flags.String("workspace", "", "")
		if flags.Parse(args[1:]) != nil || flags.NArg() != 0 || *state == "" || *workspace == "" {
			return errors.New(usage)
		}
		return run(ctx, *state, *workspace, args[0] == "doctor")
	case "status", "start", "stop", "restart":
		user := flags.Bool("user", false, "")
		if flags.Parse(args[1:]) != nil || flags.NArg() != 0 {
			return errors.New(usage)
		}
		opts := []string{"--no-pager"}
		if *user {
			opts = append(opts, "--user")
		}
		if args[0] == "status" {
			opts = append(opts, "--lines=0")
		}
		cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", append(opts, args[0], "shiguang-machine.service")...)
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		return cmd.Run()
	case "next-release": // Internal interface for the installed maintenance unit.
		if len(args) != 3 {
			return errors.New(usage)
		}
		v := nextRelease(ctx, args[1], args[2])
		if v == "" {
			return errors.New("no verified newer release metadata")
		}
		fmt.Println(v)
	case "version", "--version":
		fmt.Println(version)
	case "help", "--help", "-h":
		fmt.Println(usage)
	default:
		return errors.New(usage)
	}
	return nil
}
