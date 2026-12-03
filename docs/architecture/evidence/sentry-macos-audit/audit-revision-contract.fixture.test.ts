// AUDIT FIXTURE (scratch clone only). Fake harness, disposable data root, no provider, no network.
// Evidence class: DETERMINISTIC FAKE-HARNESS (ProjectManager + RunCoordinator in-process).
// It is NOT evidence about the installed production CLI/broker transport.
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, afterAll } from 'vitest';
import {
  SentryDatabase,
  SentryRepository,
  RuntimeInstanceLease,
  projectDataPaths,
  scanTree,
  matchImportExclusion,
} from '@qa/persistence';
import { ProjectManager, revisionMaterialPath } from '@qa/project-manager';
import { createQARunId } from '@qa/shared';
import { createFakeHarnessRegistry, RunCoordinator } from '../src/index.js';
import { writeFileSync } from 'node:fs';

const results: Record<string, unknown> = {};
const root0 = process.env['AUDIT_OUT'] ?? tmpdir();
afterAll(() => {
  writeFileSync(join(root0, 'fixture-results.json'), JSON.stringify(results, null, 1));
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function manifest(repo: SentryRepository, dataRoot: string, snapshotId: string) {
  const snap = repo.getSnapshot(snapshotId)!;
  const art = repo.getArtifact(snap.manifest.artifactId)!;
  const text = await readFile(join(dataRoot, art.relativeStoragePath), 'utf8');
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { relativePath: string; type: string; sha256: string });
}

async function env() {
  const root = await mkdtemp(join(tmpdir(), 'sentry-audit-'));
  const source = join(root, 'fixture-A');
  const dataRoot = join(root, 'data');
  await mkdir(join(source, 'src'), { recursive: true });
  await writeFile(join(source, 'README.md'), '# Fixture A\n');
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fx' }));
  await writeFile(join(source, 'src', 'a.txt'), 'a-v1');
  await writeFile(join(source, 'src', 'b.txt'), 'b-v1');
  const database = new SentryDatabase({ dataRoot });
  const repo = new SentryRepository(database);
  const lease = new RuntimeInstanceLease(repo, { autoHeartbeat: false });
  lease.start();
  const mk = (faultInjector?: (s: string) => void | Promise<void>) =>
    new ProjectManager(dataRoot, repo, {
      runtimeLease: lease,
      ...(faultInjector === undefined ? {} : { faultInjector: faultInjector as never }),
    });
  const manager = mk();
  const coord = () =>
    new RunCoordinator(dataRoot, repo, lease, createFakeHarnessRegistry('success'));
  return { root, source, dataRoot, database, repo, lease, manager, mk, coord };
}

describe('revision lifecycle R1 -> R2 -> R3 (fake harness)', () => {
  it('full sequence', async () => {
    const f = await env();
    const log: Record<string, unknown> = {};
    try {
      // --- R1
      const added = await f.manager.addProject(f.source);
      const pid = added.project.id;
      const R1 = added.revision;
      log['R1'] = { id: R1.id, hashVersion: R1.hashVersion, files: R1.stats?.fileCount };
      expect(f.repo.listRevisions(pid).map((r) => r.id)).toEqual([R1.id]);
      expect(await f.manager.revisionMaterialRoot(pid, R1.id)).toBeDefined();
      const r1Bytes = await readFile(join(revisionMaterialPath(f.dataRoot, pid, R1.id), 'src/a.txt'), 'utf8');
      expect(r1Bytes).toBe('a-v1');

      // --- modify -> R2 (change a, delete b, add c)
      await writeFile(join(f.source, 'src', 'a.txt'), 'a-v2');
      await rm(join(f.source, 'src', 'b.txt'));
      await writeFile(join(f.source, 'src', 'c.txt'), 'c-v2');
      const u2 = await f.manager.updateProjectCopy(pid);
      const R2 = u2.revision;
      expect(R2.id).not.toBe(R1.id);
      expect(R2.contentHash).not.toBe(R1.contentHash);
      expect(f.manager.getProject(pid)!.revision.id).toBe(R2.id); // R2 current
      expect(f.repo.listRevisions(pid).map((r) => r.id).sort()).toEqual([R1.id, R2.id].sort());
      // R1 material untouched
      expect(await readFile(join(revisionMaterialPath(f.dataRoot, pid, R1.id), 'src/a.txt'), 'utf8')).toBe('a-v1');
      expect(await readFile(join(revisionMaterialPath(f.dataRoot, pid, R2.id), 'src/a.txt'), 'utf8')).toBe('a-v2');
      log['R2'] = { id: R2.id, hashDiffersFromR1: true, r1Retained: true };

      // --- run on R1 (older) and on R2 (omitted) ; verify bytes via frozen manifests
      const rR1 = await f.coord().run(pid, { executionKind: 'simulation', revisionId: R1.id } as never);
      const rR2 = await f.coord().run(pid, { executionKind: 'simulation' } as never);
      const snapR1 = f.repo.getSnapshot(rR1.run.snapshotId)!;
      const snapR2 = f.repo.getSnapshot(rR2.run.snapshotId)!;
      expect(snapR1.projectRevisionId).toBe(R1.id);
      expect(snapR2.projectRevisionId).toBe(R2.id);
      const mR1 = await manifest(f.repo, f.dataRoot, snapR1.id);
      const mR2 = await manifest(f.repo, f.dataRoot, snapR2.id);
      expect(mR1.find((e) => e.relativePath === 'src/a.txt')!.sha256).toBe(sha('a-v1'));
      expect(mR2.find((e) => e.relativePath === 'src/a.txt')!.sha256).toBe(sha('a-v2'));
      expect(mR1.some((e) => e.relativePath === 'src/b.txt')).toBe(true);
      expect(mR2.some((e) => e.relativePath === 'src/b.txt')).toBe(false);
      expect(f.manager.getProject(pid)!.revision.id).toBe(R2.id); // selecting R1 did not move current
      expect(f.repo.listRevisions(pid)).toHaveLength(2); // runs created no revision
      log['select'] = { r1RunUsesR1Bytes: true, r2RunUsesR2Bytes: true, currentStillR2: true, revisionCountAfterRuns: 2 };

      // --- changed-file scope derived INDEPENDENTLY (no CLI diff exists)
      const h1 = new Map(mR1.filter((e) => e.type === 'file').map((e) => [e.relativePath, e.sha256]));
      const h2 = new Map(mR2.filter((e) => e.type === 'file').map((e) => [e.relativePath, e.sha256]));
      const changed = [...h2.keys()].filter((p) => h1.get(p) !== h2.get(p)).sort();
      const deleted = [...h1.keys()].filter((p) => !h2.has(p)).sort();
      expect(changed).toEqual(['src/a.txt', 'src/c.txt']);
      expect(deleted).toEqual(['src/b.txt']);
      const tR2 = await f.coord().run(pid, { executionKind: 'simulation', mode: 'targeted', target: { includePaths: changed } } as never);
      const spec = f.repo.getTargetSpec(tR2.run.id)!;
      expect(spec.snapshotId).toBe(tR2.run.snapshotId);
      expect(f.repo.getSnapshot(spec.snapshotId)!.projectRevisionId).toBe(R2.id);
      expect(spec.includePaths).toEqual(changed);
      log['targeted'] = { changed, deleted, boundSnapshotRevisionIsR2: true };

      // deleted path vs current (R2) -> rejected; same path vs R1 -> accepted (checked per selected snapshot)
      const badTarget = await f.coord().run(pid, { executionKind: 'simulation', mode: 'targeted', target: { includePaths: ['src/b.txt'] } } as never).catch((e) => e);
      expect(badTarget.code).toBe('INVALID_TARGET');
      const okOnR1 = await f.coord().run(pid, { executionKind: 'simulation', mode: 'targeted', revisionId: R1.id, target: { includePaths: ['src/b.txt'] } } as never);
      expect(f.repo.getSnapshot(okOnR1.run.snapshotId)!.projectRevisionId).toBe(R1.id);
      // failed target left a terminal (failed) run row and a released lock
      const failedRows = f.repo.listRuns(pid).filter((r) => r.status === 'failed');
      expect(f.manager.getManagedCopy(pid).state).toBe('ready');
      // traversal / absolute / empty
      for (const p of ['../x', '/etc/passwd', 'src/../../x']) {
        const e = await f.coord().run(pid, { executionKind: 'simulation', mode: 'targeted', target: { includePaths: [p] } } as never).catch((x) => x);
        expect(e instanceof Error).toBe(true);
      }
      const noScope = await f.coord().run(pid, { executionKind: 'simulation', mode: 'targeted' } as never).catch((e) => e);
      expect(noScope.code).toBe('INVALID_TARGET');
      const fullWithScope = await f.coord().run(pid, { executionKind: 'simulation', mode: 'full', target: { includePaths: ['src/a.txt'] } } as never).catch((e) => e);
      expect(fullWithScope.code).toBe('INVALID_TARGET');
      log['targetErrors'] = { deletedPathOnCurrent: 'INVALID_TARGET', samePathOnR1: 'accepted', failedRunRowsLeft: failedRows.length, lockReleased: true, noScope: 'INVALID_TARGET', fullWithScope: 'INVALID_TARGET' };

      // --- R3
      await writeFile(join(f.source, 'src', 'a.txt'), 'a-v3');
      const u3 = await f.manager.updateProjectCopy(pid);
      const R3 = u3.revision;
      expect(f.manager.getProject(pid)!.revision.id).toBe(R3.id);
      const before = f.repo.listRevisions(pid).length; // 3
      expect(before).toBe(3);
      // old run results still reference original revisions
      for (const [run, rev] of [[rR1, R1], [rR2, R2], [tR2, R2]] as const) {
        const stored = f.repo.getRun(run.run.id)!;
        expect(f.repo.getSnapshot(stored.snapshotId)!.projectRevisionId).toBe(rev.id);
      }
      // new full QA on R3: omitted and explicit-current both leave revision count unchanged
      const rR3 = await f.coord().run(pid, { executionKind: 'simulation' } as never);
      const rR3b = await f.coord().run(pid, { executionKind: 'simulation', revisionId: R3.id } as never);
      expect(f.repo.getSnapshot(rR3.run.snapshotId)!.projectRevisionId).toBe(R3.id);
      expect(f.repo.getSnapshot(rR3b.run.snapshotId)!.projectRevisionId).toBe(R3.id);
      expect(f.repo.listRevisions(pid)).toHaveLength(3); // no R4
      log['R3'] = { id: R3.id, oldRunsKeepRevisions: true, noR4AfterFullRuns: true };

      // --- identical update creates a NEW revision id with the same content hash
      const dup = await f.manager.updateProjectCopy(pid);
      expect(dup.revision.id).not.toBe(R3.id);
      expect(dup.revision.contentHash).toBe(R3.contentHash);
      expect(f.repo.listRevisions(pid)).toHaveLength(4);
      log['identicalUpdate'] = { newId: true, sameContentHash: true, revisionCount: 4 };

      // --- locked update
      const fakeRun = createQARunId();
      f.manager.lockProjectForRun(pid, fakeRun);
      const lockedUpdate = await f.manager.updateProjectCopy(pid).catch((e) => e);
      expect(lockedUpdate.code).toBe('ACTIVE_RUN_EXISTS');
      const lockedRun = await f.coord().run(pid, { executionKind: 'simulation' } as never).catch((e) => e);
      expect(lockedRun.code).toBe('ACTIVE_RUN_EXISTS');
      expect(f.repo.listRevisions(pid)).toHaveLength(4);
      f.manager.unlockProjectAfterRun(pid, fakeRun);
      expect(f.manager.getManagedCopy(pid).state).toBe('ready');
      log['locking'] = { updateWhileLocked: 'ACTIVE_RUN_EXISTS', runWhileLocked: 'ACTIVE_RUN_EXISTS', revisionsUnchanged: true };

      // --- stale / malformed / unknown revision ids
      const codes: Record<string, string> = {};
      for (const [k, rid] of [['malformed', 'nope'], ['unknownWellFormed', 'rev_11111111111111111111111111']] as const) {
        const e = await f.coord().run(pid, { executionKind: 'simulation', revisionId: rid } as never).catch((x) => x);
        codes[k] = e.code;
      }
      // retained material removed -> "predates retention"
      await rm(revisionMaterialPath(f.dataRoot, pid, R1.id), { recursive: true, force: true });
      const gone = await f.coord().run(pid, { executionKind: 'simulation', revisionId: R1.id } as never).catch((x) => x);
      codes['materialMissing'] = gone.code + ':' + String(gone.message).slice(0, 60);
      // tampered retained material of R2
      await writeFile(join(revisionMaterialPath(f.dataRoot, pid, R2.id), 'src/a.txt'), 'TAMPERED');
      const tamper = await f.coord().run(pid, { executionKind: 'simulation', revisionId: R2.id } as never).catch((x) => x);
      codes['tamperedMaterial'] = String(tamper.message);
      expect(f.manager.getManagedCopy(pid).state).toBe('ready');
      log['staleRevisions'] = codes;

      // --- canonical result JSON
      const exported = await (f.coord() as any).exportContent(rR2.run.id, 'json');
      const doc = JSON.parse(Buffer.from(exported.contentBase64, 'base64').toString('utf8'));
      expect(doc.projectRevision.id).toBe(R2.id);
      expect(doc.projectSnapshot.projectRevisionId).toBe(R2.id);
      log['resultJson'] = {
        topLevelKeys: Object.keys(doc),
        exportKind: doc.exportKind,
        projectRevisionKeys: Object.keys(doc.projectRevision),
        projectSnapshotKeys: Object.keys(doc.projectSnapshot),
        hasSourcePathInRevision: typeof doc.projectRevision.sourcePath === 'string',
        sizeBytes: exported.sizeBytes,
      };
    } finally {
      results['sequence'] = log;
      f.lease.release();
      f.database.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('interrupted import / update (fault injection) and uncertain post-commit failure', async () => {
    const f = await env();
    const log: Record<string, unknown> = {};
    try {
      const added = await f.manager.addProject(f.source);
      const pid = added.project.id;
      // abort during import -> nothing persisted
      const ac = new AbortController();
      ac.abort();
      const src2 = join(f.root, 'fixture-B');
      await mkdir(src2, { recursive: true });
      await writeFile(join(src2, 'x.txt'), 'x');
      const before = f.repo.listProjects().length;
      const abortedImport = await f.manager.addProject(src2, { signal: ac.signal }).catch((e) => e);
      expect(abortedImport instanceof Error).toBe(true);
      expect(f.repo.listProjects().length).toBe(before);
      log['abortedImport'] = { error: (abortedImport as { code?: string }).code, projectsUnchanged: true };

      for (const stage of ['after_context_prepared', 'after_backup_created', 'after_staging_promoted'] as const) {
        await writeFile(join(f.source, 'src', 'a.txt'), 'a-' + stage);
        const m = f.mk((s) => {
          if (s === stage) throw new Error('INJECTED ' + stage);
        });
        const revBefore = f.repo.listRevisions(pid).length;
        const e = await m.updateProjectCopy(pid).catch((x) => x);
        expect(e instanceof Error).toBe(true);
        expect(f.repo.listRevisions(pid).length).toBe(revBefore); // no revision committed
        expect(f.manager.getManagedCopy(pid).state).toBe('ready');
        expect(await readFile(join(projectDataPaths(f.dataRoot, pid).workingCopy, 'src/a.txt'), 'utf8')).toBe('a-v1');
        log['fault:' + stage] = { revisionsUnchanged: true, workingCopyRestored: true, state: 'ready' };
      }
      // failure AFTER the database commit: the caller sees an error but the revision exists
      await writeFile(join(f.source, 'src', 'a.txt'), 'a-committed');
      const m2 = f.mk((s) => {
        if (s === 'after_database_committed') throw new Error('INJECTED after commit');
      });
      const revBefore = f.repo.listRevisions(pid).length;
      const e2 = await m2.updateProjectCopy(pid).catch((x) => x);
      expect(e2 instanceof Error).toBe(true);
      const revAfter = f.repo.listRevisions(pid);
      expect(revAfter.length).toBe(revBefore + 1);
      expect(f.manager.getProject(pid)!.revision.id).toBe(revAfter.at(-1)!.id);
      log['uncertainUpdate'] = {
        callerSawError: true,
        revisionCommittedAnyway: true,
        recovery: 'list revisions and compare contentHash before retrying',
      };
    } finally {
      results['faults'] = log;
      f.lease.release();
      f.database.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('retest: engine-level behavior and what only the CLI parser enforces', async () => {
    const f = await env();
    const log: Record<string, unknown> = {};
    try {
      const added = await f.manager.addProject(f.source);
      const pid = added.project.id;
      const R1 = added.revision;
      const first = await f.coord().run(pid, { executionKind: 'simulation' } as never);
      const finding = first.findings[0]!;
      await writeFile(join(f.source, 'src', 'a.txt'), 'a-v2');
      const R2 = (await f.manager.updateProjectCopy(pid)).revision;
      const refs = { findings: [{ runId: first.run.id, findingId: finding.id }], who: 'all' as const };
      // retest without revisionId -> current revision (R2), depth ignored
      const t1 = await f.coord().run(pid, { executionKind: 'simulation', retest: refs, depth: 'fast' } as never);
      expect(f.repo.getSnapshot(t1.run.snapshotId)!.projectRevisionId).toBe(R2.id);
      expect(t1.run.configuration.executionSafeguards?.depth).toBeUndefined();
      // engine does NOT reject retest + older revision (only the CLI parser does)
      const t2 = await f.coord().run(pid, { executionKind: 'simulation', retest: refs, revisionId: R1.id } as never).catch((e) => e);
      log['engineRetestWithOlderRevision'] = t2 instanceof Error ? 'rejected:' + (t2 as { code?: string }).code : 'ACCEPTED on ' + (f.repo.getSnapshot(t2.run.snapshotId)!.projectRevisionId === R1.id ? 'R1 (older)' : 'other');
      // engine accepts a retest while the finding came from a different revision (that is the point)
      log['engineRetestDefaultsToCurrent'] = true;
      log['engineDropsDepthForRetest'] = true;
      // retest of unknown finding / foreign run
      const t3 = await f.coord().run(pid, { executionKind: 'simulation', retest: { findings: [{ runId: first.run.id, findingId: 'find_00000000000000000000000000' }], who: 'all' } } as never).catch((e) => e);
      log['unknownFinding'] = (t3 as { code?: string }).code;
    } finally {
      results['retest'] = log;
      f.lease.release();
      f.database.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('exclusions and symlinks vs content-hash equivalence', async () => {
    const f = await env();
    const log: Record<string, unknown> = {};
    try {
      // tree with excluded content + links
      const s = join(f.root, 'fixture-X');
      await mkdir(join(s, 'src'), { recursive: true });
      await mkdir(join(s, 'node_modules', 'dep'), { recursive: true });
      await mkdir(join(s, 'dist'), { recursive: true });
      await mkdir(join(s, '__pycache__'), { recursive: true });
      await writeFile(join(s, 'src', 'm.txt'), 'm');
      await writeFile(join(s, 'node_modules', 'dep', 'i.js'), 'x');
      await writeFile(join(s, 'dist', 'o.js'), 'o');
      await writeFile(join(s, '__pycache__', 'p.pyc'), 'p');
      await writeFile(join(s, 'run.log'), 'log');
      await writeFile(join(s, '.DS_Store'), 'ds');
      await writeFile(join(f.root, 'outside.txt'), 'outside');
      await symlink(join('..', 'outside.txt'), join(s, 'external-link'));
      await symlink('missing', join(s, 'broken-link'));
      await symlink('src/m.txt', join(s, 'internal-link'));
      const p1 = await f.manager.addProject(s);
      const rev = p1.revision;
      const { excludeGeneratedSource } = await import('../../project-manager/src/source-selection.js');
      // symlink scope is classified against the MANAGED COPY location, not the original source
      const srcEntries: Array<{ relativePath: string; linkScope?: string }> = [];
      await scanTree(s, { exclude: (rp, t) => excludeGeneratedSource(rp, t) || matchImportExclusion(rp, undefined, t), onEntry: (e) => { srcEntries.push(e as never); } });
      const wcEntries: Array<{ relativePath: string; linkScope?: string }> = [];
      await scanTree(projectDataPaths(f.dataRoot, p1.project.id).workingCopy, { exclude: (rp, t) => matchImportExclusion(rp, undefined, t), onEntry: (e) => { wcEntries.push(e as never); } });
      const scopeOf = (arr: typeof srcEntries, n: string) => arr.find((e) => e.relativePath === n)?.linkScope;
      log['linkScopeSourceVsManagedCopy'] = {
        'external-link': { source: scopeOf(srcEntries, 'external-link'), managedCopy: scopeOf(wcEntries, 'external-link') },
        'broken-link': { source: scopeOf(srcEntries, 'broken-link'), managedCopy: scopeOf(wcEntries, 'broken-link') },
        'internal-link': { source: scopeOf(srcEntries, 'internal-link'), managedCopy: scopeOf(wcEntries, 'internal-link') },
      };
      // naive candidate hash (everything) vs revision hash
      const naive = await scanTree(s);
      expect(naive.contentHash).not.toBe(rev.contentHash);
      // hash of the SAME tree with only the exclusion set applied (what Nexus must reproduce)
      const withExcl = await scanTree(s, { exclude: (rp, t) => matchImportExclusion(rp, undefined, t) });
      // working copy was copied with excludeGeneratedSource first, so __pycache__ never entered it
      const wcHash = (await scanTree(projectDataPaths(f.dataRoot, p1.project.id).workingCopy, { exclude: (rp, t) => matchImportExclusion(rp, undefined, t) })).contentHash;
      expect(wcHash).toBe(rev.contentHash);
      // file mode is not part of the hash: chmod only -> same hash
      const { chmod } = await import('node:fs/promises');
      const beforeMode = (await scanTree(s, { exclude: (rp, t) => matchImportExclusion(rp, undefined, t) })).contentHash;
      await chmod(join(s, 'src', 'm.txt'), 0o755);
      const afterMode = (await scanTree(s, { exclude: (rp, t) => matchImportExclusion(rp, undefined, t) })).contentHash;
      await chmod(join(s, 'src', 'm.txt'), 0o644);
      // reproduce the full import selection: generated-source selection THEN hash exclusions
      const importView = (await scanTree(s, { exclude: (rp, t) => excludeGeneratedSource(rp, t) || matchImportExclusion(rp, undefined, t) })).contentHash;
      log['hashes'] = {
        fileModeChangeKeepsHash: beforeMode === afterMode,
        generatedSourceSelectionPlusExclusionsOnSourceEqualsRevision: importView === rev.contentHash,
        naiveEqualsRevision: naive.contentHash === rev.contentHash,
        exclusionOnlyOnSourceEqualsRevision: withExcl.contentHash === rev.contentHash, // false: __pycache__ is also skipped at copy time
        exclusionOnWorkingCopyEqualsRevision: wcHash === rev.contentHash,
        hashVersion: rev.hashVersion,
      };
      // changing ONLY excluded content: same hash, NEW revision id
      await writeFile(join(s, 'node_modules', 'dep', 'i.js'), 'changed');
      await writeFile(join(s, 'run.log'), 'changed');
      await writeFile(join(s, 'dist', 'o.js'), 'changed');
      const u = await f.manager.updateProjectCopy(p1.project.id);
      expect(u.revision.contentHash).toBe(rev.contentHash);
      expect(u.revision.id).not.toBe(rev.id);
      log['excludedOnlyChange'] = { sameContentHash: true, newRevisionId: true };
      // changing a symlink target (external) changes the hash
      await rm(join(s, 'external-link'));
      await symlink(join('..', 'outside2.txt'), join(s, 'external-link'));
      const u2 = await f.manager.updateProjectCopy(p1.project.id);
      expect(u2.revision.contentHash).not.toBe(u.revision.contentHash);
      log['symlinkTargetChange'] = { hashChanged: true };
      // targeted path naming an inert (external/broken) link: current vs older retained revision
      const cur = await f.coord().run(p1.project.id, { executionKind: 'simulation', mode: 'targeted', target: { includePaths: ['external-link'] } } as never).catch((e) => e);
      const old = await f.coord().run(p1.project.id, { executionKind: 'simulation', mode: 'targeted', revisionId: u.revision.id, target: { includePaths: ['external-link'] } } as never).catch((e) => e);
      log['targetedOnInertLink'] = {
        currentRevision: cur instanceof Error ? 'rejected:' + (cur as { code?: string }).code : 'accepted',
        olderRetainedRevision: old instanceof Error ? 'rejected:' + (old as { code?: string }).code : 'accepted',
      };
      // a clean tree (no external/broken links): the source-side hash with the import view equals the revision hash
      const clean = join(f.root, 'fixture-clean');
      await mkdir(join(clean, 'src'), { recursive: true });
      await mkdir(join(clean, 'node_modules'), { recursive: true });
      await writeFile(join(clean, 'src', 'k.txt'), 'k');
      await writeFile(join(clean, 'node_modules', 'z.js'), 'z');
      await writeFile(join(clean, 'trace.log'), 'l');
      await symlink('src/k.txt', join(clean, 'in-link'));
      const pc = await f.manager.addProject(clean);
      const cleanHash = (await scanTree(clean, { exclude: (rp, t) => excludeGeneratedSource(rp, t) || matchImportExclusion(rp, undefined, t) })).contentHash;
      log['cleanTreeReproducible'] = { sourceSideImportViewEqualsRevisionHash: cleanHash === pc.revision.contentHash };
      expect(cleanHash).toBe(pc.revision.contentHash);
      const retained = await readdir(revisionMaterialPath(f.dataRoot, p1.project.id, u.revision.id));
      log['retainedEntries'] = retained.sort();
      // an excluded directory is absent from the frozen snapshot, so cannot be a target
      const ex = await f.coord().run(p1.project.id, { executionKind: 'simulation', mode: 'targeted', target: { includePaths: ['node_modules'] } } as never).catch((e) => e);
      log['targetedOnExcludedDir'] = ex instanceof Error ? 'rejected:' + (ex as { code?: string }).code : 'accepted';
    } finally {
      results['exclusions'] = log;
      f.lease.release();
      f.database.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });
  it('a genuinely in-flight run holds the project lock (update refused, cancel releases it)', async () => {
    const f = await env();
    const log: Record<string, unknown> = {};
    try {
      const added = await f.manager.addProject(f.source);
      const pid = added.project.id;
      let createdRunId: string | undefined;
      const slow = new RunCoordinator(f.dataRoot, f.repo, f.lease, createFakeHarnessRegistry('timeout'));
      const pending = slow.run(pid, { executionKind: 'simulation', runTimeoutMs: 20000, onRunCreated: (r: { id: string }) => { createdRunId = r.id; } } as never).catch((e) => e);
      for (let i = 0; i < 200 && f.manager.getManagedCopy(pid).state !== 'locked_for_run'; i += 1) await new Promise((r) => setTimeout(r, 25));
      expect(f.manager.getManagedCopy(pid).state).toBe('locked_for_run');
      await writeFile(join(f.source, 'src', 'a.txt'), 'a-while-running');
      const revBefore = f.repo.listRevisions(pid).length;
      const upd = await f.manager.updateProjectCopy(pid).catch((e) => e);
      expect(upd.code).toBe('ACTIVE_RUN_EXISTS');
      const second = await f.coord().run(pid, { executionKind: 'simulation' } as never).catch((e) => e);
      expect(second.code).toBe('ACTIVE_RUN_EXISTS');
      expect(f.repo.listRevisions(pid).length).toBe(revBefore);
      slow.requestRunCancellation(createdRunId as never);
      const settled = await pending;
      for (let i = 0; i < 200 && f.manager.getManagedCopy(pid).state !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 25));
      expect(f.manager.getManagedCopy(pid).state).toBe('ready');
      const after = await f.manager.updateProjectCopy(pid);
      expect(after.revision.id).not.toBe(added.revision.id);
      log['inFlight'] = {
        lockedWhileRunning: true,
        updateWhileRunning: 'ACTIVE_RUN_EXISTS',
        secondRunWhileRunning: 'ACTIVE_RUN_EXISTS',
        revisionsUnchangedWhileLocked: true,
        runSettledStatus: (settled as { run?: { status?: string } }).run?.status ?? String((settled as Error).message ?? settled),
        updateAfterRelease: 'ok',
      };
    } finally {
      results['inFlight'] = log;
      f.lease.release();
      f.database.close();
      await rm(f.root, { recursive: true, force: true });
    }
  }, 60000);
});
