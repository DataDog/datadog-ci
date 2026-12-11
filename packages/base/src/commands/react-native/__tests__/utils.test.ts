import fs from 'fs'
import os from 'os'

import upath from 'upath'

import {getBundleName, getReactNativeVersion, sanitizeReleaseVersion} from '../utils'

describe('react-native utils', () => {
  describe('getBundleName', () => {
    beforeEach(() => {
      vi.spyOn(fs, 'createReadStream').mockImplementation(() => undefined as any)
    })

    test('should extract the bundle name from the file ==', () => {
      expect(getBundleName('./path/index.bundle', 'android')).toBe('index.bundle')
    })

    test('should extract the bundle name from the file when no slash in path', () => {
      expect(getBundleName('index.bundle', 'android')).toBe('index.bundle')
    })

    test('should return the default iOS bundle name when no bundle is specified on iOS', () => {
      expect(getBundleName(undefined, 'ios')).toBe('main.jsbundle')
    })

    test('should return the default Android bundle name when no bundle is specified on Android', () => {
      expect(getBundleName(undefined, 'android')).toBe('index.android.bundle')
    })

    test('should return the default Vega bundle name when no bundle is specified on Vega', () => {
      expect(getBundleName(undefined, 'vega')).toBe('index.bundle')
    })
  })

  describe('sanitizeReleaseVersion', () => {
    test('should remove >= prefix', () => {
      expect(sanitizeReleaseVersion('>=2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('>=1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('>=1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove <= prefix', () => {
      expect(sanitizeReleaseVersion('<=2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('<=1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('<=1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove == prefix', () => {
      expect(sanitizeReleaseVersion('==2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('==1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('==1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove = prefix', () => {
      expect(sanitizeReleaseVersion('=2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('=1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('=1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove ~ prefix', () => {
      expect(sanitizeReleaseVersion('~2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('~1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('~1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove ^ prefix', () => {
      expect(sanitizeReleaseVersion('^2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('^1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('^1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove < prefix', () => {
      expect(sanitizeReleaseVersion('<2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('<1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('<1.0.1-rc1')).toBe('1.0.1-rc1')
    })

    test('should remove > prefix', () => {
      expect(sanitizeReleaseVersion('>2.1.0')).toBe('2.1.0')
      expect(sanitizeReleaseVersion('>1.0')).toBe('1.0')
      expect(sanitizeReleaseVersion('>1.0.1-rc1')).toBe('1.0.1-rc1')
    })
  })

  describe('getReactNativeVersion', () => {
    test('should read version from package.json with UTF-8 BOM', () => {
      const tmpDir = fs.mkdtempSync(upath.join(os.tmpdir(), 'rn-version-'))
      try {
        const pkgPath = upath.join(tmpDir, 'package.json')
        fs.writeFileSync(pkgPath, '\uFEFF{"version":"0.70.0"}', 'utf8')
        expect(getReactNativeVersion(pkgPath)).toBe('0.70.0')
      } finally {
        fs.rmSync(tmpDir, {recursive: true, force: true})
      }
    })
  })
})
