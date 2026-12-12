//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

var (
	advapi32DLL                  = syscall.NewLazyDLL("advapi32.dll")
	procCreateJobObjectW         = kernel32DLL.NewProc("CreateJobObjectW")
	procSetInformationJobObject  = kernel32DLL.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject = kernel32DLL.NewProc("AssignProcessToJobObject")
	procInitializeProcThreadAttr = kernel32DLL.NewProc("InitializeProcThreadAttributeList")
	procUpdateProcThreadAttr     = kernel32DLL.NewProc("UpdateProcThreadAttribute")
	procDeleteProcThreadAttr     = kernel32DLL.NewProc("DeleteProcThreadAttributeList")
	procResumeThread             = kernel32DLL.NewProc("ResumeThread")
	procCreateRestrictedToken    = advapi32DLL.NewProc("CreateRestrictedToken")
	procSetTokenInformation      = advapi32DLL.NewProc("SetTokenInformation")
	procConvertStringSidToSidW   = advapi32DLL.NewProc("ConvertStringSidToSidW")
	procGetLengthSid             = advapi32DLL.NewProc("GetLengthSid")
	procCreateProcessAsUserW     = advapi32DLL.NewProc("CreateProcessAsUserW")
)

const (
	jobObjectBasicUIRestrictions      = 4
	jobObjectExtendedLimitInformation = 9
	jobObjectLimitActiveProcess       = 0x00000008
	jobObjectLimitKillOnJobClose      = 0x00002000
	jobObjectUILimitAll               = 0x000000FF

	tokenAssignPrimary  = 0x0001
	tokenDuplicate      = 0x0002
	tokenQuery          = 0x0008
	tokenAdjustDefault  = 0x0080
	tokenIntegrityLevel = 25
	seGroupIntegrity    = 0x00000020
	disableMaxPrivilege = 0x00000001

	procThreadAttributeHandleList       = 0x00020002
	procThreadAttributeMitigationPolicy = 0x00020007

	mitigationWin32kDisableAlwaysOn   = uint64(1) << 28
	mitigationExtPointDisableAlwaysOn = uint64(1) << 32
	mitigationProhibitDynamicCodeOn   = uint64(1) << 36
	mitigationImageLoadNoRemoteOn     = uint64(1) << 52
	mitigationImageLoadNoLowLabelOn   = uint64(1) << 56

	createSuspended            = 0x00000004
	createUnicodeEnvironment   = 0x00000400
	extendedStartupInfoPresent = 0x00080000
	createNoWindow             = 0x08000000
)

type jobObjectBasicLimitInfo struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	_                       uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	_                       uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectExtendedLimitInfo struct {
	BasicLimitInformation jobObjectBasicLimitInfo
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type sidAndAttributes struct {
	Sid        uintptr
	Attributes uint32
	_          uint32
}

type tokenMandatoryLabel struct {
	Label sidAndAttributes
}

type startupInfoEx struct {
	StartupInfo   syscall.StartupInfo
	AttributeList unsafe.Pointer
}

func validateJailChildArgs(args []string) (isPrecompile bool, isInterpret bool, err error) {
	switch len(args) {
	case 0:
		return false, false, nil
	case 1:
		if args[0] == "--interpret" {
			return false, true, nil
		}
	case 2:
		if args[0] == "--cache" && args[1] != "" {
			return false, false, nil
		}
		if args[0] == "--precompile" && args[1] != "" {
			return true, false, nil
		}
	}
	return false, false, fmt.Errorf("unsupported --jail child arguments")
}

func buildWindowsCommandLine(exe string, args []string) string {
	parts := make([]string, 0, 1+len(args))
	parts = append(parts, syscall.EscapeArg(exe))
	for _, a := range args {
		parts = append(parts, syscall.EscapeArg(a))
	}
	return strings.Join(parts, " ")
}

func createContainmentJob() (syscall.Handle, error) {
	r1, _, err := procCreateJobObjectW.Call(0, 0)
	if r1 == 0 {
		return 0, fmt.Errorf("CreateJobObjectW: %w", err)
	}
	job := syscall.Handle(r1)
	ok := false
	defer func() {
		if !ok {
			_ = syscall.CloseHandle(job)
		}
	}()

	var ext jobObjectExtendedLimitInfo
	ext.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose | jobObjectLimitActiveProcess
	ext.BasicLimitInformation.ActiveProcessLimit = 1
	r1, _, err = procSetInformationJobObject.Call(
		uintptr(job),
		jobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&ext)),
		unsafe.Sizeof(ext),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("SetInformationJobObject(ExtendedLimit): %w", err)
	}

	uiLimits := uint32(jobObjectUILimitAll)
	r1, _, err = procSetInformationJobObject.Call(
		uintptr(job),
		jobObjectBasicUIRestrictions,
		uintptr(unsafe.Pointer(&uiLimits)),
		unsafe.Sizeof(uiLimits),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("SetInformationJobObject(UIRestrictions): %w", err)
	}
	ok = true
	return job, nil
}

func createRestrictedWorkerToken(lowIL bool) (syscall.Token, error) {
	currProc, err := syscall.GetCurrentProcess()
	if err != nil {
		return 0, err
	}
	var selfToken syscall.Token
	if err := syscall.OpenProcessToken(
		currProc,
		tokenDuplicate|tokenAssignPrimary|tokenQuery|tokenAdjustDefault,
		&selfToken,
	); err != nil {
		return 0, fmt.Errorf("OpenProcessToken: %w", err)
	}
	defer selfToken.Close()

	// Strip all privileges via DISABLE_MAX_PRIVILEGE. Avoid LUA_TOKEN so
	// non-interactive service WindowStations (whose DACLs check the caller's
	// group SID) do not fail kernel32 initialization with STATUS_DLL_INIT_FAILED;
	// Low Integrity Level below blocks writes to Medium+ objects before DACLs.
	var restricted syscall.Token
	r1, _, callErr := procCreateRestrictedToken.Call(
		uintptr(selfToken),
		disableMaxPrivilege,
		0, 0,
		0, 0,
		0, 0,
		uintptr(unsafe.Pointer(&restricted)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("CreateRestrictedToken: %w", callErr)
	}
	ok := false
	defer func() {
		if !ok {
			_ = restricted.Close()
		}
	}()

	if lowIL {
		// Low Integrity Level (S-1-16-4096) enforces NO_WRITE_UP against all
		// Medium+ files, registry keys, and processes.
		sidStr, err := syscall.UTF16PtrFromString("S-1-16-4096")
		if err != nil {
			return 0, err
		}
		var sid uintptr
		r1, _, callErr = procConvertStringSidToSidW.Call(
			uintptr(unsafe.Pointer(sidStr)),
			uintptr(unsafe.Pointer(&sid)),
		)
		if r1 == 0 {
			return 0, fmt.Errorf("ConvertStringSidToSidW(LowIL): %w", callErr)
		}
		defer syscall.LocalFree(syscall.Handle(sid))

		sidLen, _, _ := procGetLengthSid.Call(sid)
		tml := tokenMandatoryLabel{
			Label: sidAndAttributes{
				Sid:        sid,
				Attributes: seGroupIntegrity,
			},
		}
		r1, _, callErr = procSetTokenInformation.Call(
			uintptr(restricted),
			tokenIntegrityLevel,
			uintptr(unsafe.Pointer(&tml)),
			unsafe.Sizeof(tml)+sidLen,
		)
		if r1 == 0 {
			return 0, fmt.Errorf("SetTokenInformation(LowIL): %w", callErr)
		}
	}
	ok = true
	return restricted, nil
}

func spawnJailedWindowsChild(exe string, childArgs []string, isPrecompile, isInterpret, closeLauncherStdio bool) (int, error) {
	job, err := createContainmentJob()
	if err != nil {
		return 1, err
	}
	defer syscall.CloseHandle(job)

	token, err := createRestrictedWorkerToken(!isPrecompile)
	if err != nil {
		return 1, err
	}
	defer token.Close()

	stdIn, _ := syscall.GetStdHandle(syscall.STD_INPUT_HANDLE)
	stdOut, _ := syscall.GetStdHandle(syscall.STD_OUTPUT_HANDLE)
	stdErr, _ := syscall.GetStdHandle(syscall.STD_ERROR_HANDLE)

	var inheritHandles []syscall.Handle
	addHandle := func(h syscall.Handle) {
		if h == 0 || h == syscall.InvalidHandle {
			return
		}
		for _, existing := range inheritHandles {
			if existing == h {
				return
			}
		}
		_ = syscall.SetHandleInformation(h, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT)
		inheritHandles = append(inheritHandles, h)
	}
	addHandle(stdIn)
	addHandle(stdOut)
	addHandle(stdErr)

	attrCount := uintptr(1)
	if len(inheritHandles) > 0 {
		attrCount++
	}
	var attrSize uintptr
	_, _, _ = procInitializeProcThreadAttr.Call(0, attrCount, 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		return 1, fmt.Errorf("InitializeProcThreadAttributeList size query failed")
	}
	attrBuf := make([]byte, attrSize)
	r1, _, callErr := procInitializeProcThreadAttr.Call(
		uintptr(unsafe.Pointer(&attrBuf[0])),
		attrCount,
		0,
		uintptr(unsafe.Pointer(&attrSize)),
	)
	if r1 == 0 {
		return 1, fmt.Errorf("InitializeProcThreadAttributeList: %w", callErr)
	}
	defer procDeleteProcThreadAttr.Call(uintptr(unsafe.Pointer(&attrBuf[0])))

	mitigation := mitigationWin32kDisableAlwaysOn |
		mitigationExtPointDisableAlwaysOn |
		mitigationImageLoadNoRemoteOn |
		mitigationImageLoadNoLowLabelOn
	if isInterpret {
		mitigation |= mitigationProhibitDynamicCodeOn
	}
	r1, _, callErr = procUpdateProcThreadAttr.Call(
		uintptr(unsafe.Pointer(&attrBuf[0])),
		0,
		procThreadAttributeMitigationPolicy,
		uintptr(unsafe.Pointer(&mitigation)),
		unsafe.Sizeof(mitigation),
		0,
		0,
	)
	if r1 == 0 {
		return 1, fmt.Errorf("UpdateProcThreadAttribute(MitigationPolicy): %w", callErr)
	}

	if len(inheritHandles) > 0 {
		r1, _, callErr = procUpdateProcThreadAttr.Call(
			uintptr(unsafe.Pointer(&attrBuf[0])),
			0,
			procThreadAttributeHandleList,
			uintptr(unsafe.Pointer(&inheritHandles[0])),
			uintptr(len(inheritHandles))*unsafe.Sizeof(inheritHandles[0]),
			0,
			0,
		)
		if r1 == 0 {
			return 1, fmt.Errorf("UpdateProcThreadAttribute(HandleList): %w", callErr)
		}
	}

	var siEx startupInfoEx
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	siEx.StartupInfo.Flags = syscall.STARTF_USESTDHANDLES
	siEx.StartupInfo.StdInput = stdIn
	siEx.StartupInfo.StdOutput = stdOut
	siEx.StartupInfo.StdErr = stdErr
	siEx.AttributeList = unsafe.Pointer(&attrBuf[0])

	exeUTF16, err := syscall.UTF16PtrFromString(exe)
	if err != nil {
		return 1, err
	}
	cmdUTF16, err := syscall.UTF16PtrFromString(buildWindowsCommandLine(exe, childArgs))
	if err != nil {
		return 1, err
	}
	cwdUTF16, err := syscall.UTF16PtrFromString(filepath.Dir(exe))
	if err != nil {
		return 1, err
	}
	emptyEnv := [2]uint16{0, 0}

	var pi syscall.ProcessInformation
	inheritFlag := uintptr(0)
	if len(inheritHandles) > 0 {
		inheritFlag = 1
	}
	flags := uintptr(createSuspended | extendedStartupInfoPresent | createUnicodeEnvironment | createNoWindow)
	r1, _, callErr = procCreateProcessAsUserW.Call(
		uintptr(token),
		uintptr(unsafe.Pointer(exeUTF16)),
		uintptr(unsafe.Pointer(cmdUTF16)),
		0,
		0,
		inheritFlag,
		flags,
		uintptr(unsafe.Pointer(&emptyEnv[0])),
		uintptr(unsafe.Pointer(cwdUTF16)),
		uintptr(unsafe.Pointer(&siEx.StartupInfo)),
		uintptr(unsafe.Pointer(&pi)),
	)
	runtime.KeepAlive(mitigation)
	runtime.KeepAlive(inheritHandles)
	runtime.KeepAlive(attrBuf)
	runtime.KeepAlive(emptyEnv)
	if r1 == 0 {
		return 1, fmt.Errorf("CreateProcessAsUserW: %w", callErr)
	}
	defer syscall.CloseHandle(pi.Process)
	defer syscall.CloseHandle(pi.Thread)

	r1, _, callErr = procAssignProcessToJobObject.Call(uintptr(job), uintptr(pi.Process))
	if r1 == 0 {
		_ = syscall.TerminateProcess(pi.Process, 1)
		return 1, fmt.Errorf("AssignProcessToJobObject: %w", callErr)
	}

	if closeLauncherStdio {
		if stdIn != 0 && stdIn != syscall.InvalidHandle {
			_ = syscall.CloseHandle(stdIn)
		}
		if stdOut != 0 && stdOut != syscall.InvalidHandle && stdOut != stdIn {
			_ = syscall.CloseHandle(stdOut)
		}
	}

	r1, _, callErr = procResumeThread.Call(uintptr(pi.Thread))
	if int32(r1) == -1 {
		_ = syscall.TerminateProcess(pi.Process, 1)
		return 1, fmt.Errorf("ResumeThread: %w", callErr)
	}

	if _, err := syscall.WaitForSingleObject(pi.Process, syscall.INFINITE); err != nil {
		return 1, fmt.Errorf("WaitForSingleObject: %w", err)
	}
	var exitCode uint32
	if err := syscall.GetExitCodeProcess(pi.Process, &exitCode); err != nil {
		return 1, fmt.Errorf("GetExitCodeProcess: %w", err)
	}
	return int(exitCode), nil
}

func runWindowsJail(childArgs []string) int {
	isPrecompile, isInterpret, err := validateJailChildArgs(childArgs)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	code, err := spawnJailedWindowsChild(exe, childArgs, isPrecompile, isInterpret, true)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return code
}
