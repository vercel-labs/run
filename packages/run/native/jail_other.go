//go:build !windows

package main

func runWindowsJail(_ []string) int {
	return 2
}
