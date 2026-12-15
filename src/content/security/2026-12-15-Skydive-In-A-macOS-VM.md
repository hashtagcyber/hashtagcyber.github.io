---
title: "Running ChatGPT Skydive in a macOS VM, With No Extra Software"
description: "Give Skydive a Mac of its own: a macOS guest built from Apple's Virtualization framework, with mic and speakers passed through and the network fenced off from your LAN."
pubDate: 2026-12-15T00:00:00.000Z
slug: "2026-12-15-Skydive-In-A-macOS-VM"
tags:
  - security
  - ai
---

## Why put Skydive in a VM

Skydive is the computer-control mode OpenAI added to the ChatGPT desktop app for Mac on December 14, 2026. You speak or type, and it watches your screen and clicks, types and navigates for you ([Meet Skydive](https://openai.com/index/meet-skydive/)).

That means an agent with Screen Recording and Accessibility rights on the Mac where your mail, password manager and work sessions live. A macOS virtual machine gives it a Mac of its own: a clean guest with only the apps and accounts you choose to put there, and a disk image you can copy before a risky task and delete afterwards.

macOS can run that guest itself. The Virtualization framework ships in the OS, and about 250 lines of Swift turn it into a working VM with the host's microphone and speakers attached, so Skydive's voice mode works inside the guest.

OpenAI's pages do not mention virtual machines. The steps below use Apple's documented APIs and OpenAI's documented setup flow.

Want your agent to do the build for you? Hand it [skybox.md](/skybox.md). It is this post rewritten as a runbook.

## What you need

| Item | Requirement |
| --- | --- |
| Host Mac | Apple silicon. Intel Macs cannot run macOS guests with this framework. |
| Host macOS | 26 or later, so it can install a macOS 26 guest. Skydive requires macOS 26 or later ([OpenAI help](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac)). |
| Free disk | About 60 GB: roughly 20 GB for the installer download plus the guest disk as it fills. |
| Memory | 16 GB or more on the host. The guest takes 8 GB. |
| ChatGPT plan | Pro (outside the EEA, UK and Switzerland) or a Business Premium seat. Plus and Business Standard do not include Skydive. |
| Compiler | Apple's Xcode Command Line Tools. |

Everything used here comes from Apple. The Virtualization framework is part of macOS, and the Command Line Tools install with `xcode-select --install`.

## Build the VM app

The whole VM host is three text files and four commands. I call the app Skybox.

1. Install Apple's compiler: `xcode-select --install`.
2. Make a folder: `mkdir ~/skybox && cd ~/skybox`.
3. Save the three files below into it.
4. Run the build commands at the end of this section.

### main.swift

On first launch this downloads the newest macOS your Mac can virtualize and installs it. On every later launch it boots the guest. The audio lines are explained in the microphone section.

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

### Info.plist

The microphone line is required. Without it macOS denies the app microphone access and the guest hears silence ([Apple: Audio](https://developer.apple.com/documentation/virtualization/audio)).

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

### skybox.entitlements

The first key lets the app create virtual machines. The second lets it open the microphone.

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

### Build and sign

```sh
cd ~/skybox
mkdir -p Skybox.app/Contents/MacOS
swiftc -O main.swift -o Skybox.app/Contents/MacOS/Skybox
cp Info.plist Skybox.app/Contents/Info.plist
codesign --force --sign - --entitlements skybox.entitlements Skybox.app
```

`--sign -` is an ad hoc signature, so no Apple Developer account is involved. The app runs only on the Mac that built it, which is all this needs.

## Install macOS in the guest

1. Run `open ~/skybox/Skybox.app`.
2. Click Allow when macOS asks whether Skybox may use the microphone.
3. Wait. The window title shows the download and then the install percentage. The installer is a multi-gigabyte file, so the download is the slow part.
4. When the "macOS is installed" message appears, click OK. Skybox quits.
5. Open Skybox again. The guest boots into Setup Assistant.
6. Create a local user. Skip the Apple Account sign-in; Skydive does not need it, and the guest stays cleaner without your iCloud data.
7. In the guest, open System Settings > General > Software Update and install any pending update.

Everything lives in `~/Skybox.bundle`: the disk image, the machine identity and the installer. To shut down, use Apple menu > Shut Down inside the guest. Closing the window is the same as pulling the power cord.

Once the guest is set up and shut down, keep a clean copy. On APFS the clone is instant and takes no extra space until the two diverge:

```sh
cp -Rc ~/Skybox.bundle ~/Skybox-clean.bundle
```

To roll back, delete `~/Skybox.bundle` and clone the clean copy back.

## Pass through the microphone and speakers

The guest gets one virtual sound card with two streams: an input fed by the host's microphone and an output played on the host's speakers. These seven lines in `makeConfiguration` do it:

```swift
let input = VZVirtioSoundDeviceInputStreamConfiguration()
input.source = VZHostAudioInputStreamSource()
let output = VZVirtioSoundDeviceOutputStreamConfiguration()
output.sink = VZHostAudioOutputStreamSink()
let sound = VZVirtioSoundDeviceConfiguration()
sound.streams = [input, output]
config.audioDevices = [sound]
```

Speakers need nothing else. The microphone has to be allowed at three points, and voice fails silently if any one is missing:

| Layer | What allows it | Where to check |
| --- | --- | --- |
| App bundle | `NSMicrophoneUsageDescription` in Info.plist and the `audio-input` entitlement | Already in the files above |
| Host macOS | The Allow click on Skybox's first launch | Host: System Settings > Privacy & Security > Microphone > Skybox |
| Guest macOS | The microphone prompt during Skydive setup | Guest: System Settings > Privacy & Security > Microphone |

### Test it before you install Skydive

1. In the guest, open System Settings > Sound.
2. Under Output, pick the listed device and play an alert sound. You should hear it on the host's speakers.
3. Under Input, pick the listed device and talk. The input level meter should move, and the host's menu bar should show the orange microphone indicator.

### Choosing the device

The guest has no device picker of its own. It follows whatever the host uses as its default input and output. To move Skydive to a headset, select the headset on the host in System Settings > Sound, or from the Sound menu in Control Center. A USB or Bluetooth microphone is not handed to the guest as a device; the guest only ever sees the one virtual microphone.

Use headphones for voice sessions. With open speakers the microphone picks up the guest's own audio.

## Sandbox the guest's network

By default the guest can reach the host and every device on your LAN. The host's built-in `pf` firewall narrows that to internet access only.

The guest sits on a private subnet behind the host, normally `192.168.64.0/24`, with the host as its gateway at `192.168.64.1`. All guest traffic enters the host on one bridge interface, so the rules filter there. The guest still needs DHCP and DNS from the gateway address; everything else aimed at the host or a private address is dropped.

1. With the guest running, find the bridge and its subnet on the host: `ifconfig | grep -A4 '^bridge1'`. It is usually `bridge100`, and a higher number if other VMs or containers are running.
2. Save the rules below as `/etc/pf.anchors/skybox`, changing the three values at the top if yours differ.
3. Load them and enable the firewall.
4. Check from inside the guest.

### /etc/pf.anchors/skybox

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

### Load the rules

```sh
sudo pfctl -a com.apple/skybox -f /etc/pf.anchors/skybox
sudo pfctl -E
```

The stock `/etc/pf.conf` already evaluates every anchor under `com.apple/`, so loading the rules there needs no edit to that file.

### Check from inside the guest

| Command in the guest's Terminal | Expected |
| --- | --- |
| `curl -I https://example.com` | A response |
| `ping -c 2 <your router's LAN address>` | No reply |
| `nc -vz -G 3 192.168.64.1 22` | Times out |
| `nc -vz -G 3 <another LAN device> 80` | Times out |

Restart the guest after loading the rules. Connections it opened earlier keep working until they close.

### What the rules do and do not cover

- The router's own address is blocked. The guest reaches the internet through it but cannot open its admin page.
- The rules do not survive a host reboot. Run the two load commands again after each restart.
- To remove them: `sudo pfctl -a com.apple/skybox -F rules`.
- Outbound internet stays open. The rules stop the guest from reaching your other machines, not from sending data out.

## Install and run Skydive in the guest

Everything in this section happens inside the VM window. The steps are OpenAI's own setup flow ([Using Skydive on your Mac](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac)).

1. In the guest's Safari, download the ChatGPT desktop app for Mac from OpenAI ([app page](https://learn.chatgpt.com/docs/app)) and move it to Applications.
2. Open ChatGPT and sign in with the Pro or Business Premium account.
3. Choose Check for Updates from the app menu, then quit and reopen ChatGPT.
4. Select Skydive at the bottom of the sidebar, next to your profile.
5. Allow Screen Recording when prompted.
6. Allow Accessibility (macOS may label it "Device Control and Data Access"). If Skydive is not in the list, drag its icon from the setup window into the list and turn on the switch.
7. Allow the microphone. This is the guest-side permission from the table above.
8. Pick a keyboard shortcut. The default is Control + Space.

After setup, press the shortcut while the VM window has focus. Skybox sends system keys to the guest, so Control + Space reaches Skydive and not the host. Command + D switches between Voice and Typing.

Two habits from OpenAI's guidance carry over unchanged. Watch what it does before it sends a message or shares anything sensitive. To stop a task, use the Stop button or press Esc twice within one second.

The guest is only as isolated as you keep it. Skydive can see and use any account you sign in to inside the VM, and the network rules do not limit what it sends to the internet. Sign in to what the task needs and nothing else.

## Troubleshooting and limits

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Skybox quits at launch with a virtualization error | The entitlements were not applied | Run the `codesign` line again, then check with `codesign -d --entitlements - Skybox.app` |
| Guest input meter stays flat | Host microphone permission is off | Host: System Settings > Privacy & Security > Microphone > turn on Skybox, then restart Skybox |
| Microphone worked, then stopped after a rebuild | Each ad hoc build has a new signature, so the host forgets the old grant | Run `tccutil reset Microphone local.skybox` on the host and allow it again |
| No microphone prompt ever appeared | Info.plist is missing from the bundle | Copy it to `Skybox.app/Contents/Info.plist` and sign again |
| Sound comes from the wrong speakers | The guest follows the host's default output | Change the output device on the host |
| Install fails partway | Interrupted download or full disk | Free space and reopen Skybox; it reuses `RestoreImage.ipsw` if the download finished |
| Skydive is missing from the ChatGPT sidebar | Plan, region or an old app build | Confirm the account is Pro or Business Premium, then Check for Updates and relaunch |
| Control + Space opens the host's input menu | The VM window does not have focus | Click inside the VM window first |

Known limits:

- Skydive streams live video of the screen, so a starved guest feels slow. Raise `cpuCount` and `memoryGiB` at the top of `main.swift` and rebuild if it lags.
- The disk size is fixed at install. Change `diskGiB` before the first launch.
- Listening counts against your Skydive allowance even when you are not speaking, so mute or close it when idle.

## Sources

- [Meet Skydive](https://openai.com/index/meet-skydive/), OpenAI, December 14, 2026
- [Using Skydive on your Mac](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac), OpenAI Help Center
- [Audio](https://developer.apple.com/documentation/virtualization/audio), Apple Virtualization framework documentation
- [Installing macOS on a virtual machine](https://developer.apple.com/documentation/virtualization/installing-macos-on-a-virtual-machine), Apple
- [Running macOS in a virtual machine on Apple silicon](https://developer.apple.com/documentation/virtualization/running-macos-in-a-virtual-machine-on-apple-silicon), Apple sample code

Was this article helpful? Got feedback? Email feedback@totallylegitsite.com
