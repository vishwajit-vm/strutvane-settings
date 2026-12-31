/**
 * Reading `config/tenancy.ts` and a written migration as text (acceptance A-15, A-16): both file
 * shapes (the skeleton's TypeScript and create-strutvane's JSON), comments, unreadable values that
 * must refuse instead of guessing, and the fix messages. Fuzzed: no input throws, and a comment
 * never turns tenancy on.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TENANT_COLUMN,
  decideTenancy,
  migrationMismatch,
  migrationTenantColumn,
  mismatchFix,
  tenancyFromText,
  unreadableFix,
  withoutComments,
} from '../src/install/tenancy.ts'

/** What create-strutvane 0.5.7 writes for `--teams` (the A-16 file). */
const INSTALLER_JSON = `// Teams: each customer company sees only its own data. Isolation: the ORM tenant scope, plus PostgreSQL row-level security as a second lock.
// \`node strut migrate\` and \`db:seed\` read this file directly, so keep it plain data.
// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).
export default {
  "enabled": true,
  "column": "tenant_id",
  "resolver": "session"
}
`

describe('tenancyFromText', () => {
  it.each([
    ['the installer JSON (quoted keys)', INSTALLER_JSON, true, 'tenant_id'],
    ['bare keys', "export default { enabled: true, column: 'team_id' }", true, 'team_id'],
    [
      'single-quoted keys',
      "export default { 'enabled': true, 'column': 'org_id' }",
      true,
      'org_id',
    ],
    [
      'template-string column',
      'export default { enabled: true, column: `account_id` }',
      true,
      'account_id',
    ],
    ['odd whitespace', 'export default {\n\t"enabled"\t :\n  true ,\r\n}', true, 'tenant_id'],
    ['off', 'export default { "enabled": false, "column": "tenant_id" }', false, 'tenant_id'],
    ['no enabled key', 'export default { column: "tenant_id" }', false, 'tenant_id'],
    ['an empty file', '', false, 'tenant_id'],
  ])('%s', (_name, source, enabled, column) => {
    expect(tenancyFromText(source)).toEqual({ enabled, column })
  })

  it('a missing file is tenancy off', () => {
    expect(tenancyFromText(undefined)).toEqual({ enabled: false, column: DEFAULT_TENANT_COLUMN })
  })

  it('comments never count, but a // inside a string is not a comment', () => {
    const source = `// enabled: true
/* "enabled": true, column: 'nope' */
export default {
  enabled: false, // was enabled: true
  "url": "https://teams.example/enabled: true",
}
`
    expect(tenancyFromText(source)).toEqual({ enabled: false, column: 'tenant_id' })
    expect(withoutComments('"https://x" // note')).toBe('"https://x" ')
    expect(withoutComments("'it\\'s' /* a */ b")).toBe("'it\\'s'   b")
    expect(withoutComments('a /* never closed')).toBe('a  ')
    expect(withoutComments('"unterminated\nnext // c')).toBe('"unterminated\nnext ')
  })

  it('a longer key that ends in enabled is not the key', () => {
    expect(tenancyFromText('export default { rlsEnabled: true }').enabled).toBe(false)
    expect(tenancyFromText('export default { $enabled: true }').enabled).toBe(false)
    expect(tenancyFromText(`export default { "enabled': true }`).enabled).toBe(false)
  })

  it.each([
    ['a value in code', 'export default { enabled: env.boolean("TEAMS") }'],
    ['two keys that disagree', 'export default { enabled: true, rls: { enabled: false } }'],
    ['one literal and one in code', 'export default { enabled: true, x: { enabled: flag } }'],
  ])('says unknown for %s', (_name, source) => {
    expect(tenancyFromText(source).enabled).toBeUndefined()
  })

  it.each([
    ['a column in code', 'export default { enabled: true, column: env("COL") }'],
    ['an invalid column name', 'export default { enabled: true, column: "Tenant-Id" }'],
    ['an empty column name', 'export default { enabled: true, column: "" }'],
    ['two columns', 'export default { enabled: true, column: "a_id", x: { column: "b_id" } }'],
  ])('says the column is unknown for %s', (_name, source) => {
    expect(tenancyFromText(source).column).toBeUndefined()
  })

  it('never throws, and a comment never turns tenancy on (fuzz)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        expect(() => tenancyFromText(text)).not.toThrow()
        const commented = `// ${text.replaceAll('\n', ' ')}\nexport default { enabled: false }`
        expect(tenancyFromText(commented).enabled).not.toBe(true)
      }),
    )
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (text) => {
        expect(() => migrationTenantColumn(text)).not.toThrow()
      }),
    )
  })
})

describe('decideTenancy', () => {
  it('an answer wins over the file', () => {
    expect(decideTenancy(true, { enabled: false, column: 'team_id' })).toEqual({
      tenancy: true,
      column: 'team_id',
    })
    expect(decideTenancy(false, { enabled: true, column: 'team_id' })).toEqual({
      tenancy: false,
      column: 'team_id',
    })
  })

  it('without an answer the file decides', () => {
    expect(decideTenancy(undefined, tenancyFromText(INSTALLER_JSON))).toEqual({
      tenancy: true,
      column: 'tenant_id',
    })
    expect(decideTenancy('yes', tenancyFromText(undefined))).toEqual({
      tenancy: false,
      column: 'tenant_id',
    })
  })

  it('refuses when neither can say, and --no-tenancy settles an unreadable file', () => {
    expect(decideTenancy(undefined, { enabled: undefined, column: 'tenant_id' })).toEqual({
      unreadable: 'enabled',
    })
    expect(decideTenancy(undefined, { enabled: true, column: undefined })).toEqual({
      unreadable: 'column',
    })
    expect(decideTenancy(true, { enabled: undefined, column: undefined })).toEqual({
      unreadable: 'column',
    })
    expect(decideTenancy(false, { enabled: undefined, column: undefined })).toEqual({
      tenancy: false,
      column: 'tenant_id',
    })
  })
})

describe('migrations', () => {
  it('reads the tenant column of a written migration, ignoring comments', () => {
    expect(migrationTenantColumn('t.tenant()')).toBe('tenant_id')
    expect(migrationTenantColumn("        t.tenant('team_id')")).toBe('team_id')
    expect(migrationTenantColumn('t.tenant( "org_id" )')).toBe('org_id')
    expect(migrationTenantColumn("// t.tenant() scopes it\nt.string('uuid')")).toBeUndefined()
    expect(migrationTenantColumn("/* t.tenant('x') */ t.id()")).toBeUndefined()
  })

  it('compares a migration with the decision', () => {
    const on = { tenancy: true, column: 'tenant_id' }
    const off = { tenancy: false, column: 'tenant_id' }
    expect(migrationMismatch("t.string('uuid')", on)).toEqual({ has: undefined })
    expect(migrationMismatch('t.tenant()', on)).toBeUndefined()
    expect(migrationMismatch("t.tenant('team_id')", on)).toEqual({ has: 'team_id' })
    expect(migrationMismatch('t.tenant()', off)).toEqual({ has: 'tenant_id' })
    expect(migrationMismatch("t.string('uuid')", off)).toBeUndefined()
  })

  it('the fix names the file, both cases and the exact commands', () => {
    const fix = mismatchFix({
      path: 'database/migrations/x.ts',
      command: 'install:pkg',
      decision: { tenancy: true, column: 'tenant_id' },
      has: undefined,
    })
    expect(fix).toContain('database/migrations/x.ts was written without a tenant column')
    expect(fix).toContain('tenancy is on with the tenant column tenant_id')
    expect(fix).toContain('changed nothing')
    expect(fix).toContain('node strut install:pkg --tenancy')
    expect(fix).toContain('node strut migrate:rollback')
    expect(fix).toContain('node strut migrate:status')
    const off = mismatchFix({
      path: 'p.ts',
      command: 'install:pkg',
      decision: { tenancy: false, column: 'tenant_id' },
      has: 'team_id',
    })
    expect(off).toContain('with the tenant column team_id, but tenancy is off')
    expect(off).toContain('node strut install:pkg --no-tenancy')
  })

  it('the unreadable message says which setting and how to answer', () => {
    expect(unreadableFix({ unreadable: 'enabled' }, 'install:pkg')).toContain(
      'sets enabled (whether tenancy is on)',
    )
    expect(unreadableFix({ unreadable: 'column' }, 'install:pkg')).toContain('sets column')
    expect(unreadableFix({ unreadable: 'enabled' }, 'install:pkg')).toContain(
      'node strut install:pkg --tenancy',
    )
  })
})
