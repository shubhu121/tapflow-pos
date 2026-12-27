import { describe, it, expect } from 'vitest'
import { grpcEmulatorBackendAvailable, pickAndroidBackend } from '../AndroidAgent'

describe('pickAndroidBackend', () => {
  it('defaults emulators (emulator-* serial) to the gRPC host-encode path on macOS', () => {
    expect(pickAndroidBackend('emulator-5554', {}, 'darwin')).toBe('grpc')
  })

  it('defaults emulators to scrcpy on Windows and Linux, which cannot run the macOS host encoder', () => {
    expect(pickAndroidBackend('emulator-5554', {}, 'win32')).toBe('scrcpy')
    expect(pickAndroidBackend('emulator-5554', {}, 'linux')).toBe('scrcpy')
  })

  it('defaults real devices to scrcpy on every host', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(pickAndroidBackend('39021FDH200ABC', {}, platform)).toBe('scrcpy')
    }
  })

  it('honors TAPFLOW_ANDROID_BACKEND=scrcpy on an emulator', () => {
    expect(pickAndroidBackend('emulator-5554', { TAPFLOW_ANDROID_BACKEND: 'scrcpy' }, 'darwin')).toBe('scrcpy')
  })

  it('honors TAPFLOW_ANDROID_BACKEND=grpc on a real device', () => {
    expect(pickAndroidBackend('39021FDH200ABC', { TAPFLOW_ANDROID_BACKEND: 'grpc' }, 'darwin')).toBe('grpc')
  })

  it('honors TAPFLOW_ANDROID_BACKEND=grpc for an emulator off macOS too', () => {
    expect(pickAndroidBackend('emulator-5554', { TAPFLOW_ANDROID_BACKEND: 'grpc' }, 'linux')).toBe('grpc')
  })
})

describe('grpcEmulatorBackendAvailable', () => {
  it('is true on macOS only, by default', () => {
    expect(grpcEmulatorBackendAvailable({}, 'darwin')).toBe(true)
    expect(grpcEmulatorBackendAvailable({}, 'win32')).toBe(false)
    expect(grpcEmulatorBackendAvailable({}, 'linux')).toBe(false)
  })

  it('follows the override in both directions', () => {
    expect(grpcEmulatorBackendAvailable({ TAPFLOW_ANDROID_BACKEND: 'scrcpy' }, 'darwin')).toBe(false)
    expect(grpcEmulatorBackendAvailable({ TAPFLOW_ANDROID_BACKEND: 'grpc' }, 'linux')).toBe(true)
  })
})
