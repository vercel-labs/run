//go:build !linux || (!amd64 && !arm64)

package main

import "errors"

func prepareLinuxSelfJail(_, _ string, _ int) error {
	return errors.New("linux self-jail is only supported on linux/amd64 and linux/arm64")
}
