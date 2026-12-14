//go:build (!linux && !darwin && !windows) || (linux && !amd64 && !arm64)

package main

func hardenProcess() error {
	return nil
}
