# Skybox: run ChatGPT Skydive in a macOS VM

This is a runbook for a coding agent working on a user's Mac. Follow it top to bottom. It builds Skybox, a small macOS app that uses Apple's Virtualization framework to run a macOS guest with the host's microphone and speakers attached, then fences the guest off from the local network so ChatGPT Skydive can run inside it.

The human-readable version is at https://hashtagcyber.github.io/security/posts/2026-12-15-Skydive-In-A-macOS-VM/.

## Rules for the agent

- Install nothing except Apple's Xcode Command Line Tools. No Homebrew, UTM, Parallels, VMware or Xcode.
- Write the three source files exactly as given. Do not refactor them.
- Do not edit `/etc/pf.conf`. The firewall rules load into an anchor it already evaluates.
- Never delete `~/Skybox.bundle` or `~/Skybox.bundle/RestoreImage.ipsw` without asking the user. The installer download is about 20 GB.
- Never close the Skybox window or kill the Skybox process while the guest is running. That is a hard power-off. Ask the user to choose Apple menu > Shut Down inside the guest.
- Stop and hand over to the user at every step marked **User**. Those steps need clicks in a GUI, a password, or an account sign-in that you must not perform.

## Step 0: check the host

Run these and stop with a clear message if any check fails.

| Check | Command | Must be |
| --- | --- | --- |
| Apple silicon | `uname -m` | `arm64` |
| macOS version | `sw_vers -productVersion` | 26 or later |
| Free disk | `df -g ~ \| tail -1` | 60 GB or more available |
| Memory | `sysctl -n hw.memsize` | 17179869184 (16 GB) or more |
| Compiler | `xcrun --find swiftc` | A path |

If the compiler check fails, run `xcode-select --install`. **User:** complete the installer dialog. Re-run the check afterwards.

Confirm with the user that their ChatGPT account is Pro (outside the EEA, UK and Switzerland) or a Business Premium seat. Skydive is not included with Plus or Business Standard.

## Step 1: write the source files

Create `~/skybox` and write these three files into it.

### ~/skybox/main.swift

Sizing is at the top: `cpuCount`, `memoryGiB`, `diskGiB`. Ask the user before changing them. The disk size cannot change after the install.

```swift
import Cocoa
import AVFoundation
import Virtualization

// Sizing. Change these before the first launch; the disk size is fixed at install time.
let cpuCount = 4
let memoryGiB: UInt64 = 8
let diskGiB: UInt64 = 80

let gib: UInt64 = 1 << 30
let fm = FileManager.default
let vmDir = fm.homeDirectoryForCurrentUser.appendingPathComponent("Skybox.bundle")
let diskURL = vmDir.appendingPathComponent("Disk.img")
let auxURL = vmDir.appendingPathComponent("AuxiliaryStorage")
let machineIDURL = vmDir.appendingPathComponent("MachineIdentifier")
let hardwareModelURL = vmDir.appendingPathComponent("HardwareModel")
let ipswURL = vmDir.appendingPathComponent("RestoreImage.ipsw")
let installedMarkerURL = vmDir.appendingPathComponent("Installed")

struct SkyboxError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

final class AppDelegate: NSObject, NSApplicationDelegate, VZVirtualMachineDelegate {
    var window: NSWindow!
    let vmView = VZVirtualMachineView()
    var vm: VZVirtualMachine?
    var installer: VZMacOSInstaller?
    var observers: [NSKeyValueObservation] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        appItem.submenu = NSMenu()
        appItem.submenu?.addItem(withTitle: "Quit Skybox", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(appItem)
        NSApp.mainMenu = menu

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        vmView.capturesSystemKeys = true
        vmView.automaticallyReconfiguresDisplay = true
        window.contentView = vmView
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        status("Skybox")

        try? fm.createDirectory(at: vmDir, withIntermediateDirectories: true)

        // Ask the host for the microphone before the VM starts, so the
        // guest's input stream has audio from the first boot.
        AVCaptureDevice.requestAccess(for: .audio) { _ in
            DispatchQueue.main.async {
                if fm.fileExists(atPath: installedMarkerURL.path) {
                    self.boot()
                } else {
                    self.fetchInstaller()
                }
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // MARK: Shared configuration

    func makeConfiguration(platform: VZMacPlatformConfiguration,
                           minCPU: Int = 1, minMemory: UInt64 = 0) throws -> VZVirtualMachineConfiguration {
        let config = VZVirtualMachineConfiguration()
        config.platform = platform
        config.bootLoader = VZMacOSBootLoader()

        config.cpuCount = min(max(cpuCount, minCPU, VZVirtualMachineConfiguration.minimumAllowedCPUCount),
                              VZVirtualMachineConfiguration.maximumAllowedCPUCount)
        config.memorySize = min(max(memoryGiB * gib, minMemory, VZVirtualMachineConfiguration.minimumAllowedMemorySize),
                                VZVirtualMachineConfiguration.maximumAllowedMemorySize)

        let graphics = VZMacGraphicsDeviceConfiguration()
        graphics.displays = [VZMacGraphicsDisplayConfiguration(widthInPixels: 1920, heightInPixels: 1200, pixelsPerInch: 80)]
        config.graphicsDevices = [graphics]

        let disk = try VZDiskImageStorageDeviceAttachment(url: diskURL, readOnly: false)
        config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment: disk)]

        let network = VZVirtioNetworkDeviceConfiguration()
        network.attachment = VZNATNetworkDeviceAttachment()
        config.networkDevices = [network]

        config.pointingDevices = [VZMacTrackpadConfiguration()]
        config.keyboards = [VZMacKeyboardConfiguration()]

        // Microphone and speakers: one VIRTIO sound device with an input
        // stream fed by the host's default input device and an output
        // stream played on the host's default output device.
        let input = VZVirtioSoundDeviceInputStreamConfiguration()
        input.source = VZHostAudioInputStreamSource()
        let output = VZVirtioSoundDeviceOutputStreamConfiguration()
        output.sink = VZHostAudioOutputStreamSink()
        let sound = VZVirtioSoundDeviceConfiguration()
        sound.streams = [input, output]
        config.audioDevices = [sound]

        try config.validate()
        return config
    }

    // MARK: First launch: download and install macOS

    func fetchInstaller() {
        if fm.fileExists(atPath: ipswURL.path) { loadImage(); return }
        status("Finding the newest macOS this Mac can virtualize")
        VZMacOSRestoreImage.fetchLatestSupported { result in
            DispatchQueue.main.async {
                switch result {
                case .failure(let error): self.fail(error)
                case .success(let image): self.download(image.url)
                }
            }
        }
    }

    func download(_ url: URL) {
        let task = URLSession.shared.downloadTask(with: url) { temp, _, error in
            // The temporary file is deleted when this handler returns, so move it first.
            var failure = error
            if let temp {
                do { try fm.moveItem(at: temp, to: ipswURL) } catch { failure = error }
            }
            DispatchQueue.main.async {
                if let failure { self.fail(failure) } else { self.loadImage() }
            }
        }
        observers.append(task.progress.observe(\.fractionCompleted, options: [.new]) { progress, _ in
            let percent = Int(progress.fractionCompleted * 100)
            DispatchQueue.main.async { self.status("Downloading macOS: \(percent)%") }
        })
        task.resume()
    }

    func loadImage() {
        status("Reading the restore image")
        VZMacOSRestoreImage.load(from: ipswURL) { result in
            DispatchQueue.main.async {
                switch result {
                case .failure(let error): self.fail(error)
                case .success(let image): self.install(image)
                }
            }
        }
    }

    func install(_ image: VZMacOSRestoreImage) {
        guard let requirements = image.mostFeaturefulSupportedConfiguration,
              requirements.hardwareModel.isSupported else {
            fail(SkyboxError("This Mac cannot virtualize the macOS version in RestoreImage.ipsw."))
            return
        }
        do {
            for url in [diskURL, auxURL, machineIDURL, hardwareModelURL] { try? fm.removeItem(at: url) }

            let platform = VZMacPlatformConfiguration()
            platform.hardwareModel = requirements.hardwareModel
            platform.machineIdentifier = VZMacMachineIdentifier()
            platform.auxiliaryStorage = try VZMacAuxiliaryStorage(creatingStorageAt: auxURL,
                                                                  hardwareModel: requirements.hardwareModel,
                                                                  options: [])
            try requirements.hardwareModel.dataRepresentation.write(to: hardwareModelURL)
            try platform.machineIdentifier.dataRepresentation.write(to: machineIDURL)

            // A sparse file: it takes real space only as the guest writes to it.
            fm.createFile(atPath: diskURL.path, contents: nil)
            let handle = try FileHandle(forWritingTo: diskURL)
            try handle.truncate(atOffset: diskGiB * gib)
            try handle.close()

            let config = try makeConfiguration(platform: platform,
                                               minCPU: requirements.minimumSupportedCPUCount,
                                               minMemory: requirements.minimumSupportedMemorySize)
            let machine = VZVirtualMachine(configuration: config)
            vm = machine
            vmView.virtualMachine = machine

            let installer = VZMacOSInstaller(virtualMachine: machine, restoringFromImageAt: ipswURL)
            self.installer = installer
            observers.append(installer.progress.observe(\.fractionCompleted, options: [.initial, .new]) { progress, _ in
                let percent = Int(progress.fractionCompleted * 100)
                DispatchQueue.main.async { self.status("Installing macOS: \(percent)%") }
            })
            installer.install { result in
                switch result {
                case .failure(let error):
                    self.fail(error)
                case .success:
                    fm.createFile(atPath: installedMarkerURL.path, contents: nil)
                    let alert = NSAlert()
                    alert.messageText = "macOS is installed"
                    alert.informativeText = "Open Skybox again to boot the virtual machine."
                    alert.runModal()
                    NSApp.terminate(nil)
                }
            }
        } catch { fail(error) }
    }

    // MARK: Every later launch: boot the VM

    func boot() {
        do {
            guard let model = VZMacHardwareModel(dataRepresentation: try Data(contentsOf: hardwareModelURL)),
                  let identifier = VZMacMachineIdentifier(dataRepresentation: try Data(contentsOf: machineIDURL)) else {
                throw SkyboxError("Skybox.bundle is damaged. Delete it, keeping RestoreImage.ipsw, and reinstall.")
            }
            let platform = VZMacPlatformConfiguration()
            platform.hardwareModel = model
            platform.machineIdentifier = identifier
            platform.auxiliaryStorage = VZMacAuxiliaryStorage(contentsOf: auxURL)

            let machine = VZVirtualMachine(configuration: try makeConfiguration(platform: platform))
            machine.delegate = self
            vm = machine
            vmView.virtualMachine = machine
            machine.start { result in
                if case .failure(let error) = result { self.fail(error) }
            }
        } catch { fail(error) }
    }

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        NSApp.terminate(nil)
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        fail(error)
    }

    // MARK: Helpers

    func status(_ text: String) {
        window.title = text
    }

    func fail(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.runModal()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
```

### ~/skybox/Info.plist

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key><string>Skybox</string>
    <key>CFBundleIdentifier</key><string>local.skybox</string>
    <key>CFBundleName</key><string>Skybox</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>1.0</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>NSMicrophoneUsageDescription</key>
    <string>Skybox passes your microphone to the virtual machine.</string>
</dict>
</plist>
```

### ~/skybox/skybox.entitlements

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.virtualization</key><true/>
    <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
```

## Step 2: build and sign

```sh
cd ~/skybox
mkdir -p Skybox.app/Contents/MacOS
swiftc -O main.swift -o Skybox.app/Contents/MacOS/Skybox
cp Info.plist Skybox.app/Contents/Info.plist
codesign --force --sign - --entitlements skybox.entitlements Skybox.app
```

Verify. The output must list both `com.apple.security.virtualization` and `com.apple.security.device.audio-input`:

```sh
codesign -d --entitlements - ~/skybox/Skybox.app
```

## Step 3: install macOS in the guest

1. Run `open ~/skybox/Skybox.app`.
2. **User:** click Allow on the microphone prompt.
3. Wait for the install. The window title shows download and install progress. Poll for completion with `test -f ~/Skybox.bundle/Installed`. Expect 30 minutes or more, mostly download time.
4. **User:** click OK on the "macOS is installed" message. Skybox quits.
5. Run `open ~/skybox/Skybox.app` again. The guest boots into Setup Assistant.
6. **User:** complete Setup Assistant. Create a local user and skip the Apple Account sign-in.
7. **User:** in the guest, install pending updates from System Settings > General > Software Update.

If the install fails, reopen Skybox. It reuses `~/Skybox.bundle/RestoreImage.ipsw` when the download finished.

Optional, with the guest shut down: keep a clean copy the user can roll back to.

```sh
cp -Rc ~/Skybox.bundle ~/Skybox-clean.bundle
```

## Step 4: check the microphone and speakers

The guest's sound card follows the host's default input and output devices. To use a headset, select it on the host, not in the guest.

**User:** in the guest, open System Settings > Sound.

- Output: play an alert sound. It should come out of the host's speakers.
- Input: talk. The input level meter should move.

If the meter stays flat, check the host: System Settings > Privacy & Security > Microphone > Skybox must be on. After a rebuild the host forgets the grant; run `tccutil reset Microphone local.skybox`, reopen Skybox, and have the user click Allow again.

## Step 5: sandbox the guest's network

This limits the guest to internet access. It blocks the host, the LAN and the router's own address, and allows only DHCP and DNS from the host's gateway address.

1. With the guest running, find the bridge interface and subnet:

```sh
ifconfig | grep -A4 '^bridge1'
```

It is usually `bridge100` with `inet 192.168.64.1`. If the name or subnet differs, change the three values at the top of the rules.

2. Write the rules to `/etc/pf.anchors/skybox`. This needs `sudo`. **User:** enter the password when asked.

```
vm_if  = "bridge100"
vm_net = "192.168.64.0/24"
vm_gw  = "192.168.64.1"

# DHCP and DNS from the host's gateway address
pass  in quick on $vm_if proto udp from any to any port 67
pass  in quick on $vm_if proto { udp tcp } from $vm_net to $vm_gw port 53

# No host, no LAN, no link-local, no multicast
block in quick on $vm_if from $vm_net to { 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 224.0.0.0/4 }

# IPv4 only, so there is no IPv6 path around the rules above
block in quick on $vm_if inet6
```

3. Dry-run, then load and enable:

```sh
sudo pfctl -n -f /etc/pf.anchors/skybox
sudo pfctl -a com.apple/skybox -f /etc/pf.anchors/skybox
sudo pfctl -E
```

4. **User:** restart the guest, then run these in the guest's Terminal and report the results.

| Command | Expected |
| --- | --- |
| `curl -I https://example.com` | A response |
| `ping -c 2 <router LAN address>` | No reply |
| `nc -vz -G 3 192.168.64.1 22` | Times out |
| `nc -vz -G 3 <another LAN device> 80` | Times out |

If the internet check fails, the interface name or subnet in the rules is wrong. If a block check succeeds, confirm the rules are loaded with `sudo pfctl -a com.apple/skybox -s rules`.

Tell the user:

- The rules do not survive a host reboot. Re-run the two load commands after each restart.
- To remove them: `sudo pfctl -a com.apple/skybox -F rules`.
- Outbound internet stays open. The rules protect the user's other machines, not data the guest sends out.

## Step 6: install Skydive in the guest

Every action here is the user's, inside the VM window. Give them this list.

1. Download the ChatGPT desktop app for Mac from OpenAI in the guest's Safari and move it to Applications.
2. Sign in with the Pro or Business Premium account.
3. Choose Check for Updates from the app menu, then quit and reopen ChatGPT.
4. Select Skydive at the bottom of the sidebar.
5. Allow Screen Recording, Accessibility ("Device Control and Data Access") and Microphone when prompted.
6. Pick a keyboard shortcut. The default is Control + Space. It reaches Skydive only while the VM window has focus.

Remind the user that Skydive can use any account signed in inside the guest, so they should sign in only to what the task needs.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Skybox quits at launch with a virtualization error | Re-run the `codesign` line and the verify command from Step 2 |
| No microphone prompt on first launch | `Skybox.app/Contents/Info.plist` is missing; copy it and sign again |
| Sound comes from the wrong device | Change the default device on the host |
| Skydive is missing from the ChatGPT sidebar | Check the plan and region, then Check for Updates and relaunch ChatGPT |
| Guest is slow | Raise `cpuCount` and `memoryGiB` in `main.swift`, rebuild, re-sign, and re-grant the microphone |

## Done when

- `~/Skybox.bundle/Installed` exists and the guest boots.
- The guest plays sound and its input meter moves.
- All four network checks in Step 5 match the expected column.
- The user has confirmed Skydive opens in the guest.

Was this article helpful? Got feedback? Email feedback@totallylegitsite.com
