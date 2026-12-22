//go:build windows

package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

var (
	advapi32DLL                   = syscall.NewLazyDLL("advapi32.dll")
	userenvDLL                    = syscall.NewLazyDLL("userenv.dll")
	procCreateJobObjectW          = kernel32DLL.NewProc("CreateJobObjectW")
	procSetInformationJobObject   = kernel32DLL.NewProc("SetInformationJobObject")
	procInitializeProcThreadAttr  = kernel32DLL.NewProc("InitializeProcThreadAttributeList")
	procUpdateProcThreadAttr      = kernel32DLL.NewProc("UpdateProcThreadAttribute")
	procDeleteProcThreadAttr      = kernel32DLL.NewProc("DeleteProcThreadAttributeList")
	procResumeThread              = kernel32DLL.NewProc("ResumeThread")
	procCreateProcessW            = kernel32DLL.NewProc("CreateProcessW")
	procCreateMutexW              = kernel32DLL.NewProc("CreateMutexW")
	procReleaseMutex              = kernel32DLL.NewProc("ReleaseMutex")
	procFreeSid                   = advapi32DLL.NewProc("FreeSid")
	procGetNamedSecurityInfoW     = advapi32DLL.NewProc("GetNamedSecurityInfoW")
	procSetNamedSecurityInfoW     = advapi32DLL.NewProc("SetNamedSecurityInfoW")
	procSetEntriesInAclW          = advapi32DLL.NewProc("SetEntriesInAclW")
	procCreateAppContainerProfile = userenvDLL.NewProc("CreateAppContainerProfile")
	procDeriveAppContainerSid     = userenvDLL.NewProc("DeriveAppContainerSidFromAppContainerName")
)

const (
	// Separate AppContainer identities ensure untrusted guest workers never
	// share write ACLs with --precompile staging directories.
	appContainerWorkerProfile     = "vercel.run.worker.v1"
	appContainerPrecompileProfile = "vercel.run.precompile.v1"
	appContainerMutexName         = `Local\vercel-run-ac-v1`

	hresultAlreadyExists = 0x800700B7

	jobObjectBasicUIRestrictions      = 4
	jobObjectExtendedLimitInformation = 9
	jobObjectLimitActiveProcess       = 0x00000008
	jobObjectLimitKillOnJobClose      = 0x00002000
	jobObjectUILimitAll               = 0x000000FF

	procThreadAttributeHandleList           = 0x00020002
	procThreadAttributeMitigationPolicy     = 0x00020007
	procThreadAttributeSecurityCapabilities = 0x00020009
	procThreadAttributeJobList              = 0x0002000D

	mitigationWin32kDisableAlwaysOn   = uint64(1) << 28
	mitigationExtPointDisableAlwaysOn = uint64(1) << 32
	mitigationProhibitDynamicCodeOn   = uint64(1) << 36
	mitigationImageLoadNoRemoteOn     = uint64(1) << 52
	mitigationImageLoadNoLowLabelOn   = uint64(1) << 56

	createSuspended            = 0x00000004
	createUnicodeEnvironment   = 0x00000400
	extendedStartupInfoPresent = 0x00080000
	createNoWindow             = 0x08000000

	seFileObject        = 1
	daclSecurityInfo    = 0x00000004
	setAccess           = 2
	trusteeIsSID        = 0
	trusteeIsUnknown    = 0
	noInheritance       = 0x0
	objectInheritAce    = 0x1
	containerInheritAce = 0x2

	fileGenericRead    = 0x00120089
	fileGenericWrite   = 0x00120116
	fileGenericExecute = 0x001200A0
	fileDeleteChild    = 0x00000040
	deleteRight        = 0x00010000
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

type securityCapabilities struct {
	AppContainerSid uintptr
	Capabilities    uintptr
	CapabilityCount uint32
	Reserved        uint32
}

type trusteeW struct {
	MultipleTrustee          uintptr
	MultipleTrusteeOperation uint32
	TrusteeForm              uint32
	TrusteeType              uint32
	Name                     uintptr
}

type explicitAccessW struct {
	AccessPermissions uint32
	AccessMode        uint32
	Inheritance       uint32
	_                 uint32
	Trustee           trusteeW
}

type startupInfoEx struct {
	StartupInfo   syscall.StartupInfo
	AttributeList unsafe.Pointer
}

func validateJailChildArgs(args []string) (cacheDir string, isPrecompile bool, isInterpret bool, err error) {
	switch len(args) {
	case 0:
		return "", false, false, nil
	case 1:
		if args[0] == "--interpret" || args[0] == "--wasm" {
			return "", false, true, nil
		}
	case 2:
		if args[0] == "--cache" && args[1] != "" {
			return args[1], false, false, nil
		}
		if args[0] == "--precompile" && args[1] != "" {
			return args[1], true, false, nil
		}
	}
	return "", false, false, fmt.Errorf("unsupported --jail child arguments")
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

// Windows named mutexes are thread-affine; pin the OS thread across
// WaitForSingleObject and ReleaseMutex so concurrent profile/ACL operations
// are strictly serialized without abandoned mutex stalls.
func withNamedMutex(name string, fn func() error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return err
	}
	r1, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(namePtr)))
	if r1 == 0 {
		return fmt.Errorf("CreateMutexW: %w", callErr)
	}
	h := syscall.Handle(r1)
	defer syscall.CloseHandle(h)

	event, err := syscall.WaitForSingleObject(h, 30_000)
	if err != nil || (event != syscall.WAIT_OBJECT_0 && event != 0x80) {
		return fmt.Errorf("WaitForSingleObject(mutex): event=%d err=%v", event, err)
	}
	defer procReleaseMutex.Call(uintptr(h))

	return fn()
}

func ensureAppContainerSidLocked(profileName string) (uintptr, func(), error) {
	namePtr, err := syscall.UTF16PtrFromString(profileName)
	if err != nil {
		return 0, nil, err
	}
	displayPtr, err := syscall.UTF16PtrFromString("run-sandbox-worker")
	if err != nil {
		return 0, nil, err
	}
	descPtr, err := syscall.UTF16PtrFromString("Isolated QuickJS Wasm worker")
	if err != nil {
		return 0, nil, err
	}

	var sid uintptr
	hr, _, _ := procCreateAppContainerProfile.Call(
		uintptr(unsafe.Pointer(namePtr)),
		uintptr(unsafe.Pointer(displayPtr)),
		uintptr(unsafe.Pointer(descPtr)),
		0,
		0,
		uintptr(unsafe.Pointer(&sid)),
	)
	if uint32(hr) == hresultAlreadyExists {
		hr, _, _ = procDeriveAppContainerSid.Call(
			uintptr(unsafe.Pointer(namePtr)),
			uintptr(unsafe.Pointer(&sid)),
		)
	}
	if uint32(hr) != 0 || sid == 0 {
		return 0, nil, fmt.Errorf("CreateAppContainerProfile/DeriveSid(%s) failed: hresult=0x%08x", profileName, uint32(hr))
	}
	return sid, func() {
		_, _, _ = procFreeSid.Call(sid)
	}, nil
}

func grantPathAccess(path string, sid uintptr, accessMask, inheritance uint32) error {
	pathPtr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	var oldDACL uintptr
	var secDesc uintptr
	r1, _, _ := procGetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		seFileObject,
		daclSecurityInfo,
		0,
		0,
		uintptr(unsafe.Pointer(&oldDACL)),
		0,
		uintptr(unsafe.Pointer(&secDesc)),
	)
	if r1 != 0 {
		return fmt.Errorf("GetNamedSecurityInfoW(%s): error=%d", path, r1)
	}
	defer syscall.LocalFree(syscall.Handle(secDesc))

	ea := explicitAccessW{
		AccessPermissions: accessMask,
		AccessMode:        setAccess,
		Inheritance:       inheritance,
		Trustee: trusteeW{
			TrusteeForm: trusteeIsSID,
			TrusteeType: trusteeIsUnknown,
			Name:        sid,
		},
	}
	var newDACL uintptr
	r1, _, _ = procSetEntriesInAclW.Call(
		1,
		uintptr(unsafe.Pointer(&ea)),
		oldDACL,
		uintptr(unsafe.Pointer(&newDACL)),
	)
	if r1 != 0 {
		return fmt.Errorf("SetEntriesInAclW(%s): error=%d", path, r1)
	}
	defer syscall.LocalFree(syscall.Handle(newDACL))

	r1, _, _ = procSetNamedSecurityInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		seFileObject,
		daclSecurityInfo,
		0,
		0,
		newDACL,
		0,
	)
	if r1 != 0 {
		return fmt.Errorf("SetNamedSecurityInfoW(%s): error=%d", path, r1)
	}
	return nil
}

// Copy src to a temp file, apply the AppContainer RX ACL BEFORE publishing via
// os.Rename so no concurrent launcher can ever observe an un-ACL'd binary.
func stageExecutableWithACL(src, dst string, sid uintptr) error {
	if _, err := os.Stat(dst); err == nil {
		return grantPathAccess(dst, sid, fileGenericRead|fileGenericExecute, noInheritance)
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := fmt.Sprintf("%s.tmp-%d", dst, os.Getpid())
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := grantPathAccess(tmp, sid, fileGenericRead|fileGenericExecute, noInheritance); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		if _, statErr := os.Stat(dst); statErr == nil {
			return grantPathAccess(dst, sid, fileGenericRead|fileGenericExecute, noInheritance)
		}
		return err
	}
	return nil
}

func prepareAppContainerExecutableLocked(exe string, sid uintptr) (string, error) {
	if err := grantPathAccess(exe, sid, fileGenericRead|fileGenericExecute, noInheritance); err == nil {
		return exe, nil
	}
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData == "" {
		return "", fmt.Errorf("cannot grant AppContainer RX access to %s and LOCALAPPDATA is unset", exe)
	}
	st, err := os.Stat(exe)
	if err != nil {
		return "", err
	}
	stageDir := filepath.Join(localAppData, "run-aot", "ac-bin", fmt.Sprintf("%d-%d", st.Size(), st.ModTime().UnixNano()))
	if err := os.MkdirAll(stageDir, 0o700); err != nil {
		return "", err
	}
	stagedExe := filepath.Join(stageDir, filepath.Base(exe))
	if err := stageExecutableWithACL(exe, stagedExe, sid); err != nil {
		return "", err
	}
	return stagedExe, nil
}

func spawnJailedWindowsChild(exe string, childArgs []string, cacheDir string, isPrecompile, isInterpret, closeLauncherStdio bool) (int, error) {
	job, err := createContainmentJob()
	if err != nil {
		return 1, err
	}
	defer syscall.CloseHandle(job)

	profileName := appContainerWorkerProfile
	if isPrecompile {
		profileName = appContainerPrecompileProfile
	}

	var acSid uintptr
	var freeSid func()
	var launchExe string
	if err := withNamedMutex(appContainerMutexName, func() error {
		var setupErr error
		acSid, freeSid, setupErr = ensureAppContainerSidLocked(profileName)
		if setupErr != nil {
			return setupErr
		}
		launchExe, setupErr = prepareAppContainerExecutableLocked(exe, acSid)
		if setupErr != nil {
			freeSid()
			freeSid = nil
			return setupErr
		}
		if cacheDir != "" {
			mask := uint32(fileGenericRead)
			if isPrecompile {
				mask = fileGenericRead | fileGenericWrite | fileGenericExecute | fileDeleteChild | deleteRight
			}
			if setupErr = grantPathAccess(cacheDir, acSid, mask, objectInheritAce|containerInheritAce); setupErr != nil {
				freeSid()
				freeSid = nil
				return setupErr
			}
		}
		return nil
	}); err != nil {
		return 1, err
	}
	defer freeSid()

	stdIn, _ := syscall.GetStdHandle(syscall.STD_INPUT_HANDLE)
	stdOut, _ := syscall.GetStdHandle(syscall.STD_OUTPUT_HANDLE)
	stdErr, _ := syscall.GetStdHandle(syscall.STD_ERROR_HANDLE)

	var inheritHandles []syscall.Handle
	addHandle := func(h syscall.Handle) error {
		if h == 0 || h == syscall.InvalidHandle {
			return nil
		}
		for _, existing := range inheritHandles {
			if existing == h {
				return nil
			}
		}
		if err := syscall.SetHandleInformation(h, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT); err != nil {
			return fmt.Errorf("SetHandleInformation: %w", err)
		}
		inheritHandles = append(inheritHandles, h)
		return nil
	}
	for _, h := range []syscall.Handle{stdIn, stdOut, stdErr} {
		if err := addHandle(h); err != nil {
			return 1, err
		}
	}

	// SecurityCapabilities + MitigationPolicy + JobList (+ HandleList when non-empty).
	attrCount := uintptr(3)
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

	secCaps := securityCapabilities{
		AppContainerSid: acSid,
		Capabilities:    0,
		CapabilityCount: 0,
	}
	r1, _, callErr = procUpdateProcThreadAttr.Call(
		uintptr(unsafe.Pointer(&attrBuf[0])),
		0,
		procThreadAttributeSecurityCapabilities,
		uintptr(unsafe.Pointer(&secCaps)),
		unsafe.Sizeof(secCaps),
		0,
		0,
	)
	if r1 == 0 {
		return 1, fmt.Errorf("UpdateProcThreadAttribute(SecurityCapabilities): %w", callErr)
	}

	// Attach the Job Object atomically during CreateProcessW so the child can
	// never be orphaned if the launcher is killed right after process creation.
	jobList := [1]syscall.Handle{job}
	r1, _, callErr = procUpdateProcThreadAttr.Call(
		uintptr(unsafe.Pointer(&attrBuf[0])),
		0,
		procThreadAttributeJobList,
		uintptr(unsafe.Pointer(&jobList[0])),
		unsafe.Sizeof(jobList),
		0,
		0,
	)
	if r1 == 0 {
		return 1, fmt.Errorf("UpdateProcThreadAttribute(JobList): %w", callErr)
	}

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

	exeUTF16, err := syscall.UTF16PtrFromString(launchExe)
	if err != nil {
		return 1, err
	}
	cmdUTF16, err := syscall.UTF16PtrFromString(buildWindowsCommandLine(launchExe, childArgs))
	if err != nil {
		return 1, err
	}
	cwdUTF16, err := syscall.UTF16PtrFromString(filepath.Dir(launchExe))
	if err != nil {
		return 1, err
	}

	// Windows CreateProcessW(AppContainer) requires LOCALAPPDATA in the child
	// environment block (error 203 ERROR_ENVVAR_NOT_FOUND otherwise) so it can
	// rewrite it to the AppContainer's isolated package directory. All other
	// host environment variables remain stripped.
	envBlock := []uint16{0, 0}
	if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
		u, uErr := syscall.UTF16FromString("LOCALAPPDATA=" + localAppData)
		if uErr != nil {
			return 1, uErr
		}
		envBlock = append(u, 0)
	}

	var pi syscall.ProcessInformation
	inheritFlag := uintptr(0)
	if len(inheritHandles) > 0 {
		inheritFlag = 1
	}
	flags := uintptr(createSuspended | extendedStartupInfoPresent | createUnicodeEnvironment | createNoWindow)
	r1, _, callErr = procCreateProcessW.Call(
		uintptr(unsafe.Pointer(exeUTF16)),
		uintptr(unsafe.Pointer(cmdUTF16)),
		0,
		0,
		inheritFlag,
		flags,
		uintptr(unsafe.Pointer(&envBlock[0])),
		uintptr(unsafe.Pointer(cwdUTF16)),
		uintptr(unsafe.Pointer(&siEx.StartupInfo)),
		uintptr(unsafe.Pointer(&pi)),
	)
	runtime.KeepAlive(secCaps)
	runtime.KeepAlive(jobList)
	runtime.KeepAlive(mitigation)
	runtime.KeepAlive(inheritHandles)
	runtime.KeepAlive(attrBuf)
	runtime.KeepAlive(envBlock)
	if r1 == 0 {
		return 1, fmt.Errorf("CreateProcessW(AppContainer): %w", callErr)
	}
	defer syscall.CloseHandle(pi.Process)
	defer syscall.CloseHandle(pi.Thread)

	if closeLauncherStdio {
		if stdIn != 0 && stdIn != syscall.InvalidHandle && stdIn != stdErr {
			_ = syscall.CloseHandle(stdIn)
		}
		if stdOut != 0 && stdOut != syscall.InvalidHandle && stdOut != stdIn && stdOut != stdErr {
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
	cacheDir, isPrecompile, isInterpret, err := validateJailChildArgs(childArgs)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	code, err := spawnJailedWindowsChild(exe, childArgs, cacheDir, isPrecompile, isInterpret, true)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return code
}
