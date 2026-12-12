//go:build windows

package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

var (
	kernel32DLL                 = syscall.NewLazyDLL("kernel32.dll")
	procSetProcessMitigationPol = kernel32DLL.NewProc("SetProcessMitigationPolicy")
	procGetProcessMitigationPol = kernel32DLL.NewProc("GetProcessMitigationPolicy")
)

const (
	processDynamicCodePolicy         = 2
	processStrictHandleCheckPolicy   = 3
	processSystemCallDisablePolicy   = 4
	processExtensionPointDisablePol  = 6
	processImageLoadPolicy           = 10
	prohibitDynamicCodeFlag          = uint32(1 << 0)
	strictHandleCheckFlags           = uint32((1 << 0) | (1 << 1))
	disallowWin32kSystemCallsFlag    = uint32(1 << 0)
	disableExtensionPointFlag        = uint32(1 << 0)
	imageLoadNoRemoteAndLowLabelFlag = uint32((1 << 0) | (1 << 1))
)

func getMitigationFlags(policy uint32) (uint32, error) {
	h, err := syscall.GetCurrentProcess()
	if err != nil {
		return 0, err
	}
	var flags uint32
	r1, _, callErr := procGetProcessMitigationPol.Call(
		uintptr(h),
		uintptr(policy),
		uintptr(unsafe.Pointer(&flags)),
		unsafe.Sizeof(flags),
	)
	if r1 == 0 {
		return 0, callErr
	}
	return flags, nil
}

func ensureMitigationPolicy(name string, policy, requiredFlags uint32) error {
	if current, err := getMitigationFlags(policy); err == nil && (current&requiredFlags) == requiredFlags {
		return nil
	}
	flags := requiredFlags
	r1, _, callErr := procSetProcessMitigationPol.Call(
		uintptr(policy),
		uintptr(unsafe.Pointer(&flags)),
		unsafe.Sizeof(flags),
	)
	if r1 == 0 {
		// Re-check in case the policy was already permanently enabled at process creation.
		if current, err := getMitigationFlags(policy); err == nil && (current&requiredFlags) == requiredFlags {
			return nil
		}
		return fmt.Errorf("SetProcessMitigationPolicy(%s): %w", name, callErr)
	}
	return nil
}

// hardenProcess locks down the Windows worker after AOT machine code is mapped
// and before any untrusted guest code executes. ProhibitDynamicCode (ACG)
// provides kernel-enforced W^X preventing VirtualAlloc/VirtualProtect RX/RWX.
func hardenProcess() error {
	policies := []struct {
		name   string
		policy uint32
		flags  uint32
	}{
		{"ProcessDynamicCodePolicy", processDynamicCodePolicy, prohibitDynamicCodeFlag},
		{"ProcessSystemCallDisablePolicy", processSystemCallDisablePolicy, disallowWin32kSystemCallsFlag},
		{"ProcessExtensionPointDisablePolicy", processExtensionPointDisablePol, disableExtensionPointFlag},
		{"ProcessImageLoadPolicy", processImageLoadPolicy, imageLoadNoRemoteAndLowLabelFlag},
		{"ProcessStrictHandleCheckPolicy", processStrictHandleCheckPolicy, strictHandleCheckFlags},
	}
	for _, p := range policies {
		if err := ensureMitigationPolicy(p.name, p.policy, p.flags); err != nil {
			return err
		}
	}
	return nil
}
