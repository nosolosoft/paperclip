import contextlib
import copy
import io
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

import iqa

H = 3600
NOW = 1_800_000_000.0
CFG = dict(iqa.DEFAULTS, companyId='c', ownerUserId='u', agentId='a', enabled=True)
R = 'nosolosoft/pathtime'
A1, A2, A3 = 'a' * 40, 'b' * 40, 'c' * 40


def obs(n=3, first_age=5 * H, last_age=H, ci='green', heads=None, stuck=False, issue=None, deployed=False):
    heads = {R: A1} if heads is None else heads
    return {'heads': heads, 'ci': {r: ci for r in heads}, 'red': {r: [] for r in heads},
            'ciStuck': {r: stuck for r in heads}, 'nItems': n,
            'firstItemTs': NOW - first_age if heads else None, 'lastItemTs': NOW - last_age if heads else None,
            'deployed': deployed, 'prod': {}, 'issue': issue}


def issue(status='done', live=False, decisions=(), owner=(), last_run=None, run_after=True, progress=False):
    return {'status': status, 'assignee': None, 'live': live, 'runAfterWoke': run_after, 'lastRun': last_run,
            'progress': progress, 'ownerComments': list(owner), 'decisions': list(decisions), 'agentBusy': False}


def dec(did='d1', status='open', heads=None, chosen=None, verdict='LISTO'):
    return {'id': did, 'status': status, 'chosen': chosen, 'heads': {R: A1} if heads is None else heads,
            'verdict': verdict, 'createdAt': NOW - H}


def batch(phase='reported', head=A1, **kw):
    b = {'issueId': 'i', 'identifier': 'NSS-1', 'token': 't', 'phase': phase,
         'repos': {R: {'prodSha': A3, 'head': head, 'ci': 'green', 'items': []}},
         'reviewedHeads': {R: head} if phase == 'reported' else None, 'wokeAt': NOW - 2 * H,
         'lastExtendAt': NOW - 5 * H, 'noProgressRuns': 0}
    b.update(kw)
    return b


class OpenThreshold(unittest.TestCase):
    def test_size_and_age(self):
        self.assertEqual(iqa.decide_batch(None, obs(n=2), NOW, CFG)[0], 'none')
        self.assertEqual(iqa.decide_batch(None, obs(n=3), NOW, CFG)[0], 'open')
        self.assertEqual(iqa.decide_batch(None, obs(n=2, first_age=25 * H), NOW, CFG)[0], 'open')

    def test_settle(self):
        self.assertEqual(iqa.decide_batch(None, obs(last_age=600), NOW, CFG), ('none', 'settling'))

    def test_ci(self):
        o = obs(ci='red')
        self.assertEqual(iqa.decide_batch(None, o, NOW, CFG), ('none', 'ci_red'))
        self.assertIn('batch_ci_red', [a[1] for a in iqa.batch_alerts('Periklos', None, o, NOW, CFG)])
        self.assertEqual(iqa.decide_batch(None, obs(ci='pending'), NOW, CFG), ('none', 'ci_wait'))
        o = obs(ci='pending', stuck=True)
        self.assertEqual(iqa.decide_batch(None, o, NOW, CFG)[0], 'open')
        self.assertIn('batch_ci_stuck', [a[1] for a in iqa.batch_alerts('Periklos', None, o, NOW, CFG)])


class CiInheritance(unittest.TestCase):
    def test_green_inherited(self):
        checks = {A1: [], A2: [{'name': 'Build', 'status': 'completed', 'conclusion': 'success'}]}
        res = iqa.ci_for_head(R, A1, [A2, A3], {}, fetch=lambda r, s: checks.get(s, []))
        self.assertEqual(res, ('green_inherited', []))

    def test_none_and_red(self):
        self.assertEqual(iqa.ci_for_head(R, A1, [A2], {}, fetch=lambda r, s: [])[0], 'none')
        red = [{'name': 'Tests', 'status': 'completed', 'conclusion': 'failure'}]
        self.assertEqual(iqa.ci_for_head(R, A1, [A2], {}, fetch=lambda r, s: red if s == A2 else []), ('red', ['Tests']))

    def test_merge_only_head_inherits_pr_head(self):
        fs = '\x1f'
        items = iqa.parse_log(fs.join([A1, '30', f'{A3} {A2}', 'Merge pull request #189 from nosolosoft/NSS-1019-x']))
        self.assertEqual(iqa.ci_fallback_shas(items, A1), [A2])
        checks = {A2: [{'name': 'Frontend Tests', 'status': 'completed', 'conclusion': 'success'}]}
        res = iqa.ci_for_head(R, A1, iqa.ci_fallback_shas(items, A1), {}, fetch=lambda r, s: checks.get(s, []))
        self.assertEqual(res, ('green_inherited', []))

    def test_rerun_turns_red_green(self):
        cache = {}
        red = [{'id': 1, 'name': 'Cobertura', 'status': 'completed', 'conclusion': 'failure'}]
        self.assertEqual(iqa.ci_of(R, A1, cache, fetch=lambda r, s: red), ('red', ['Cobertura']))
        rerun = red + [{'id': 2, 'name': 'Cobertura', 'status': 'completed', 'conclusion': 'success'}]
        self.assertEqual(iqa.ci_of(R, A1, cache, fetch=lambda r, s: rerun), ('green', []))

    def test_cache_only_final(self):
        cache = {}
        iqa.ci_of(R, A1, cache, fetch=lambda r, s: [{'name': 'x', 'status': 'in_progress', 'conclusion': None}])
        self.assertNotIn(A1, cache)
        iqa.ci_of(R, A1, cache, fetch=lambda r, s: [{'name': 'x', 'status': 'completed', 'conclusion': 'success'}])
        self.assertEqual(cache[A1]['ci'], 'green')


def check(conclusion='success', status='completed', name='Tests', id=1):
    return {'id': id, 'name': name, 'status': status, 'conclusion': conclusion}


RUNNING = check(None, 'in_progress')


class ProvenCi(unittest.TestCase):
    """`proven_ci` sobre un repositorio git real; solo los checks de GitHub son fixtures."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.git('init', '-q', '--bare')
        self.checks = {}
        p = mock.patch.object(iqa, 'fetch_checks', lambda repo, sha: self.checks.get(sha, []))
        p.start()
        self.addCleanup(p.stop)
        self.base = self.commit('base')
        self.pr = self.commit('pr', self.base)
        self.head = self.commit('pr', self.base, self.pr)

    def git(self, *args, stdin=''):
        env = dict(os.environ, **{f'GIT_{who}_{k}': 'x' for who in ('AUTHOR', 'COMMITTER') for k in ('NAME', 'EMAIL')})
        return subprocess.run(['git', '-C', self.dir, *args], input=stdin, env=env, text=True, check=True,
                              capture_output=True).stdout.strip()

    def commit(self, content, *parents, msg='x'):
        blob = self.git('hash-object', '-w', '--stdin', stdin=content)
        tree = self.git('mktree', stdin=f'100644 blob {blob}\tf\n')
        return self.git('commit-tree', tree, '-m', msg, *(a for p in parents for a in ('-p', p)))

    def proven(self, head=None):
        return iqa.proven_ci(R, self.dir, head or self.head)

    def test_same_tree(self):
        for checks, want in (([check()], ('green_same_tree', self.pr)), ([check('failure')], ('red', self.pr)),
                             ([RUNNING], ('pending', self.pr)), ([check('skipped')], ('skipped', self.pr)),
                             ([], ('none', None))):
            with self.subTest(want=want):
                self.checks = {self.pr: checks}
                self.assertEqual(self.proven(), want)

    def test_own_checks_win(self):
        for own, want in ((check(), 'green'), (check('failure'), 'red'), (RUNNING, 'pending'), (check('skipped'), 'skipped')):
            with self.subTest(want=want):
                self.checks = {self.pr: [check()], self.head: [own]}
                self.assertEqual(self.proven(), (want, self.head))

    def test_other_tree_or_older_base_is_not_proof(self):
        moved = self.commit('otro cambio en la base', self.base)
        same = self.commit('pr', self.base, msg='y')  # la base llegó al mismo árbol por otro camino: la PR se probó sin ella
        for head in (self.commit('combinado', moved, self.pr), self.commit('pr', moved, self.pr),
                     self.commit('pr', same, self.pr), self.commit('directo', self.head)):
            with self.subTest(head=head):
                self.checks = {self.pr: [check()], self.base: [check()], moved: [check()], self.head: [check()]}
                self.assertEqual(self.proven(head), ('none', None))


class ReportedBatch(unittest.TestCase):
    def test_new_head_invalidates_then_extends(self):
        b = batch()
        o = obs(heads={R: A2}, issue=issue(decisions=[dec()]))
        self.assertEqual(iqa.decide_batch(b, o, NOW, CFG), ('invalidate', 'd1'))
        o = obs(heads={R: A2}, issue=issue(decisions=[dec(status='cancelled')]))
        self.assertEqual(iqa.decide_batch(b, o, NOW, CFG), ('extend', 'new_items'))

    def test_extend_waits(self):
        o = obs(heads={R: A2}, issue=issue(live=True, decisions=[dec(status='cancelled')]))
        self.assertEqual(iqa.decide_batch(batch(), o, NOW, CFG), ('none', 'run_live'))
        o = obs(heads={R: A2}, issue=issue(decisions=[dec(status='cancelled')]))
        self.assertEqual(iqa.decide_batch(batch(lastExtendAt=NOW - H), o, NOW, CFG), ('none', 'extend_interval'))

    def test_same_head_idle(self):
        self.assertEqual(iqa.decide_batch(batch(), obs(issue=issue(decisions=[dec()])), NOW, CFG), ('none', 'reported'))

    def test_deployed_repo_is_not_a_change(self):
        self.assertFalse(iqa.heads_changed({}, {R: A1}))
        self.assertTrue(iqa.heads_changed({R: A2}, {R: A1}))


class Reviewing(unittest.TestCase):
    def run_done(self, **kw):
        return issue(status='in_progress', last_run={'id': 'r', 'status': 'succeeded', 'finishedAt': NOW - 60}, **kw)

    def test_rewake_and_stall(self):
        b = batch(phase='reviewing')
        self.assertEqual(iqa.decide_batch(b, obs(issue=self.run_done()), NOW, CFG), ('rewake', 'no_progress'))
        with mock.patch.object(iqa, 'patch_issue') as p:
            for i in range(1, 3):
                b['wokeAt'] = NOW - 2 * H
                b = iqa.apply_action(CFG, 'Periklos', b, 'rewake', 'no_progress', {}, {}, NOW, {})
                self.assertEqual(b['noProgressRuns'], i)
            self.assertEqual(p.call_count, 2)
            b['wokeAt'] = NOW - 2 * H
            b = iqa.apply_action(CFG, 'Periklos', b, 'rewake', 'no_progress', {}, {}, NOW, {})
            self.assertEqual(p.call_count, 2)
        self.assertEqual(iqa.decide_batch(b, obs(issue=self.run_done()), NOW, CFG), ('none', 'stalled'))
        self.assertIn('batch_no_verdict', [a[1] for a in iqa.batch_alerts('Periklos', b, obs(issue=self.run_done()), NOW, CFG)])

    def test_progress_resets(self):
        b = batch(phase='reviewing', noProgressRuns=2)
        with mock.patch.object(iqa, 'patch_issue'):
            b = iqa.apply_action(CFG, 'Periklos', b, 'rewake', 'progress', {}, {}, NOW, {})
        self.assertEqual(b['noProgressRuns'], 0)

    def test_no_run_after_wake(self):
        b = batch(phase='reviewing', wokeAt=NOW - 300)
        self.assertEqual(iqa.decide_batch(b, obs(issue=issue(status='todo', run_after=False)), NOW, CFG), ('rewake', 'no_run'))
        b['wakeRetries'] = 2
        self.assertEqual(iqa.decide_batch(b, obs(issue=issue(status='todo', run_after=False)), NOW, CFG)[0], 'none')
        self.assertIn('batch_agent_stuck', [a[1] for a in iqa.batch_alerts('Periklos', b, obs(issue=issue(status='todo', run_after=False)), NOW, CFG)])

    def test_reported_only_for_same_heads(self):
        b = batch(phase='reviewing')
        self.assertEqual(iqa.decide_batch(b, obs(issue=self.run_done(decisions=[dec()])), NOW, CFG), ('reported', 'd1'))
        o = obs(issue=self.run_done(decisions=[dec(heads={R: A3}, status='cancelled')]))
        self.assertEqual(iqa.decide_batch(b, o, NOW, CFG)[0], 'rewake')


class DeployedAndDiscarded(unittest.TestCase):
    def test_deployed(self):
        self.assertEqual(iqa.decide_batch(batch(), obs(deployed=True, heads={}, issue=issue(decisions=[dec()])), NOW, CFG)[0],
                         'deployed')
        self.assertEqual(iqa.decide_batch(batch(), obs(issue=issue(decisions=[dec()])), NOW, CFG)[0], 'none')

    def test_stale_prod_not_deployed(self):
        with mock.patch('urllib.request.urlopen') as u:
            u.return_value.__enter__.return_value.read.return_value = b'{"sha": "%s", "stale_code": true}' % A2.encode()
            self.assertEqual(iqa.read_prod({'http': 'https://x/', 'jsonKey': 'sha', 'staleKey': 'stale_code'}, A1), (A1, 'stale_code'))

    def test_discard_decision_then_reopen(self):
        b = batch()
        o = obs(issue=issue(decisions=[dec(status='decided', chosen='discard')]))
        self.assertEqual(iqa.decide_batch(b, o, NOW, CFG), ('discarded', 'decision:d1'))
        with mock.patch.object(iqa, 'patch_issue'), mock.patch.object(iqa, 'cancel_decision'):
            b = iqa.apply_action(CFG, 'Periklos', b, 'discarded', 'decision:d1', o, {}, NOW, {})
        self.assertEqual((b['phase'], b['discardedHeads']), ('discarded', {R: A1}))
        o = obs(issue=issue(status='cancelled', decisions=[dec(status='decided', chosen='discard')]))
        self.assertEqual(iqa.decide_batch(b, o, NOW, CFG), ('none', 'discarded'))
        o = obs(heads={R: A2}, issue=issue(status='cancelled', decisions=[dec(status='decided', chosen='discard')]))
        self.assertEqual(iqa.decide_batch(b, o, NOW, CFG), ('extend', 'reopen'))
        text = iqa.extend_comment(b, {R: {'head': A2, 'items': [{'kind': 'pr', 'number': 9, 'nss': 'NSS-9'}]}}, True)
        self.assertTrue(text.startswith('[detector] Lote reabierto tras descarte'))
        self.assertIn('#9 (NSS-9)', text)

    def test_user_cancelled_task(self):
        self.assertEqual(iqa.decide_batch(batch(), obs(issue=issue(status='cancelled')), NOW, CFG),
                         ('discarded', 'issue_cancelled'))


class PostDeploy(unittest.TestCase):
    def test_deploy_with_checks_keeps_task_open(self):
        b = batch()
        d = dict(dec(), afterDeployChecks=3)
        state = {'postDeploy': {}}
        with mock.patch.object(iqa, 'patch_issue') as p, mock.patch.object(iqa, 'cancel_decision') as c, \
                mock.patch.object(iqa, 'teardown_preview'):
            self.assertIsNone(iqa.apply_action(CFG, 'Periklos', b, 'deployed', 'prod', obs(issue=issue(decisions=[d])), {}, NOW, state))
        c.assert_called_once_with(CFG, 'd1')
        self.assertEqual(p.call_args[0][2]['status'], 'todo')
        self.assertEqual(state['postDeploy']['NSS-1']['checks'], 3)

    def test_deploy_without_checks_closes(self):
        state = {'postDeploy': {}}
        with mock.patch.object(iqa, 'patch_issue') as p, mock.patch.object(iqa, 'cancel_decision'), \
                mock.patch.object(iqa, 'teardown_preview'):
            iqa.apply_action(CFG, 'Periklos', batch(), 'deployed', 'prod', obs(issue=issue(status='in_progress', decisions=[dec()])), {}, NOW, state)
        self.assertEqual(p.call_args[0][2], {'status': 'done'})
        self.assertEqual(state['postDeploy'], {})

    def test_closes_only_when_owner_answers(self):
        e = {'issueId': 'i', 'wokeAt': NOW - 600}
        self.assertEqual(iqa.decide_post_deploy(e, issue(status='blocked', decisions=[dec(status='open')]), NOW), ('none', 'waiting_owner'))
        self.assertEqual(iqa.decide_post_deploy(e, issue(status='blocked', decisions=[dec(status='decided', chosen='ok')]), NOW)[0], 'close')
        ran = issue(status='done', last_run={'id': 'r', 'status': 'succeeded', 'finishedAt': NOW - 60})
        self.assertEqual(iqa.decide_post_deploy(e, ran, NOW), ('rewake', 'no_decision'))


class Owner(unittest.TestCase):
    def test_owner_comment_wakes(self):
        o = obs(issue=issue(owner=[('c1', NOW - 60)]))
        self.assertEqual(iqa.decide_batch(batch(), o, NOW, CFG), ('owner_followup', 'c1'))
        o = obs(issue=issue(owner=[('c1', NOW - 60)], live=True))
        self.assertEqual(iqa.decide_batch(batch(), o, NOW, CFG)[0], 'none')


class Parsing(unittest.TestCase):
    def test_subjects(self):
        fs = '\x1f'
        out = '\n'.join([
            fs.join([A1, '30', f'{A2} {A3}', 'Merge pull request #207 from nosolosoft/fix/NSS-935-elevaci-n']),
            fs.join([A2, '20', f'{A3} {A1}', 'Merge pull request #12 from nosolosoft/nss-538-queue-priority']),
            fs.join([A3, '10', f'{A1} {A2}', 'Merge pull request #5 from nosolosoft/fix/legal-textos-propietario']),
            fs.join(['d' * 40, '5', A1, 'fix: typo']),
        ])
        items = iqa.parse_log(out)
        self.assertEqual([(i['kind'], i.get('number'), i.get('nss')) for i in items],
                         [('direct', None, None), ('pr', 5, None), ('pr', 12, 'NSS-538'), ('pr', 207, 'NSS-935')])

    def test_ssh_command_allowlist(self):
        self.assertTrue(iqa.ssh_cmd_ok('git -C /home/manu/pathtimes/app rev-parse HEAD'))
        self.assertFalse(iqa.ssh_cmd_ok('git -C /x rev-parse HEAD; rm -rf /'))
        self.assertFalse(iqa.ssh_cmd_ok('git -C /x rev-parse HEAD\n'))


class Creation(unittest.TestCase):
    def test_adopts_existing_token(self):
        b = batch(phase='creating', issueId=None, identifier=None)
        self.assertEqual(iqa.decide_batch(b, obs(), NOW, CFG), ('open', 'resume_creating'))
        with mock.patch.object(iqa, 'q', return_value=[['iid', 'NSS-77']]), mock.patch.object(iqa, 'api') as api:
            b = iqa.apply_action(CFG, 'Periklos', b, 'open', 'resume_creating', {}, {}, NOW, {'batches': {}})
        api.assert_not_called()
        self.assertEqual((b['issueId'], b['identifier'], b['phase']), ('iid', 'NSS-77', 'reviewing'))



class ManualOpen(unittest.TestCase):
    """CLI completa sobre config y estado temporales; git, ssh, gh, psql y API sustituidos por fixtures."""
    BE, FE, PT = 'nosolosoft/opptests-backend', 'nosolosoft/opptests-web-frontend', R

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.cfg = {'enabled': True, 'companyId': 'c', 'ownerUserId': 'u', 'agentId': '1' * 8 + '-1111-1111-1111-' + '1' * 12,
                    'projects': {name: {'projectId': '2' * 8 + '-2222-2222-2222-' + '2' * 12, 'repos': [{'repo': r, 'mirror': r} for r in repos]}
                                 for name, repos in (('Opptests', (self.BE, self.FE)), ('Periklos', (self.PT,)))}}
        self.write('config.json', self.cfg)
        self.repos = {self.BE: self.repo(self.BE, A1), self.FE: self.repo(self.FE, A2), self.PT: self.repo(self.PT, A3)}
        self.checks = {A1: [check()], A2: [check()]}
        self.commits = {}  # sha → (árbol, padres)
        self.observed, self.posts, self.on_post = [], [], lambda: None
        env = {'IQA_CONFIG': os.path.join(self.dir, 'config.json'), 'IQA_STATE_DIR': self.dir}
        no_io = AssertionError('E/S externa en un test')
        for p in (mock.patch.dict(os.environ, env), mock.patch.object(iqa, 'observe_repo', self.observe),
                  mock.patch.object(iqa, 'api', self.api), mock.patch.object(iqa, 'q', self.q),
                  mock.patch.object(iqa, 'read_issue', lambda *a: issue(status='todo', run_after=False)),
                  mock.patch.object(iqa, 'fetch_checks', lambda repo, sha: self.checks.get(sha, [])),
                  mock.patch.object(iqa, 'git', self.git),
                  mock.patch.object(iqa, 'is_ancestor', lambda mirror, a, b: a == b or a in self.commits[b][1]),
                  mock.patch.object(iqa, 'run', side_effect=no_io),
                  mock.patch('urllib.request.urlopen', side_effect=no_io)):
            p.start()
            self.addCleanup(p.stop)

    def repo(self, name, head, n=1, ci='green', age=H):
        ts = int(time.time() - age)
        return {'repo': name, 'head': head, 'prodSha': 'd' * 40, 'prodNote': None, 'diverged': False, 'ci': ci,
                'red': ['Tests'] if ci == 'red' else [],
                'items': [{'kind': 'direct', 'sha': f'{i:040x}', 'ts': ts, 'subject': 'x'} for i in range(n)]}

    def observe(self, rcfg, prev, cache, batch_head=None):
        self.observed.append(rcfg['repo'])
        return copy.deepcopy(self.repos[rcfg['repo']])

    def api(self, cfg, method, path, body=None):
        self.assertEqual((method, path), ('POST', '/api/companies/c/issues'))
        self.posts.append(body)
        self.on_post()
        return 201, {'id': f'i{len(self.posts)}', 'identifier': f'NSS-{len(self.posts)}'}

    def q(self, sql):
        """Búsqueda por token contra las tareas ya creadas."""
        return [[f'i{i}', f'NSS-{i}'] for i, p in enumerate(self.posts, 1)
                if p['description'].rsplit('<!-- ', 1)[1] in sql]

    def git(self, mirror, *args):
        tree, parents = self.commits[args[-1]]
        return ' '.join([tree, *parents] if '%P' in args[2] else [tree])

    def fe_merge(self, pr_tree, checks):
        """El head del frontend pasa a ser un merge sin checks, con CI solo en el head de su PR."""
        self.repos[self.FE] = self.repo(self.FE, A2, ci='green_inherited')
        base, pr = '8' * 40, '9' * 40
        self.commits = {A2: ('t1', [base, pr]), pr: (pr_tree, [base]), base: ('t0', [])}
        self.checks = {A1: [check()], pr: checks}
        return pr

    def write(self, name, obj):
        with open(os.path.join(self.dir, name), 'w') as f:
            json.dump(obj, f)

    def read(self, name):
        with open(os.path.join(self.dir, name)) as f:
            return json.load(f)

    def files(self):
        out = {}
        for n in ('state.json', 'status.json'):
            with contextlib.suppress(FileNotFoundError), open(os.path.join(self.dir, n), 'rb') as f:
                out[n] = f.read()
        return out

    def cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = iqa.main(list(argv))
        return code, json.loads(out.getvalue())

    def open(self, project='Opptests', heads=None):
        heads = heads or {self.BE: A1, self.FE: A2}
        return self.cli('open', '--project', project, *(a for r, h in heads.items() for a in ('--expect-head', f'{r}={h}')))

    def assert_aborts(self, reason, **kw):
        before, posts = self.files(), len(self.posts)
        code, out = self.open(**kw)
        self.assertEqual((code, out['opened'], out['reason']), (1, False, reason))
        self.assertEqual((self.files(), len(self.posts)), (before, posts))
        return out

    def test_two_eligible_opens_only_selected(self):
        code, out = self.open()
        self.assertEqual((code, out['opened'], out['identifier'], out['heads']), (0, True, 'NSS-1', {self.BE: A1, self.FE: A2}))
        self.assertEqual(len(self.posts), 1)
        self.assertEqual((self.posts[0]['title'], self.posts[0]['assigneeAgentId']),
                         ('QA integración Opptests: 2 cambios sin desplegar', self.cfg['agentId']))
        self.assertEqual(list(self.read('state.json')['batches']), ['Opptests'])
        self.assertEqual(self.observed, [self.BE, self.FE])

    def test_other_project_untouched(self):
        self.write('state.json', {
            'batches': {'Periklos': batch(head=A3)}, 'alerts': {'Periklos:batch_ci_red': 5},
            'projects': {'Periklos': {'fails': 2, 'prod': {self.PT: A1}, 'headSeenAt': {self.PT: {'head': A3, 'at': 7}}}},
            'postDeploy': {'NSS-0': {'project': 'Periklos'}}, 'ciCache': {A3: {'ci': 'green'}}, 'lastTickAt': 9})
        self.write('status.json', {
            'lastTickAt': 'T', 'enabled': True, 'unattended': [{'identifier': 'Periklos'}], 'notices': [{'id': 'n'}],
            'batches': {'Periklos': {'phase': 'reported'}, 'Opptests': {'phase': None}}})
        st0, su0 = self.read('state.json'), self.read('status.json')
        self.assertEqual(self.open()[0], 0)
        st1, su1 = self.read('state.json'), self.read('status.json')
        self.assertEqual(st1['batches'].pop('Opptests')['phase'], 'reviewing')
        st1['projects'].pop('Opptests')
        self.assertEqual(st1, st0)
        entry = su1['batches'].pop('Opptests')
        self.assertEqual((entry['phase'], entry['identifier'], entry['reason']), ('reviewing', 'NSS-1', 'manual'))
        su0['batches'].pop('Opptests')
        self.assertEqual(su1, su0)

    def test_head_changed(self):
        self.repos[self.FE]['head'] = 'e' * 40
        self.assertEqual(self.assert_aborts('head_changed')['actual'][self.FE], 'e' * 40)
        # también cuenta el head de un repo sin cambios pendientes
        self.repos[self.FE]['items'] = []
        self.assert_aborts('head_changed')

    def test_ineligible(self):
        self.repos[self.FE] = self.repo(self.FE, A2, age=60)
        self.assert_aborts('settling')
        self.repos[self.BE]['items'] = self.repos[self.FE]['items'] = []
        self.assert_aborts('no_items')
        self.repos[self.FE]['diverged'] = True
        self.assert_aborts('observation_diverged')
        self.write('config.json', dict(self.cfg, enabled=False))
        self.assert_aborts('disabled')

    def test_unproven_ci_never_opens_even_when_stuck(self):
        self.commits = {A2: ('t', [])}
        self.repos[self.PT]['items'] = []
        for ci, checks, reason, auto in (('red', [check('failure')], 'ci_red', 'ci_red'),
                                         ('pending', [RUNNING], 'ci_not_proven', 'threshold'),
                                         ('none', [], 'ci_not_proven', 'threshold')):
            with self.subTest(ci=ci):
                self.checks[A2] = checks
                self.repos[self.FE] = self.repo(self.FE, A2, n=2, ci=ci, age=48 * H)
                self.write('state.json', {'projects': {'Opptests': {'headSeenAt': {
                    r: {'head': h, 'at': time.time() - 48 * H} for r, h in ((self.BE, A1), (self.FE, A2))}}}})
                self.assert_aborts(reason)
                self.cli('pass')  # la pasada automática conserva su excepción de CI atascada
                self.assertEqual(self.read('status.json')['batches']['Opptests']['reason'], auto)
                self.assertEqual(len(self.posts), auto == 'threshold')
                self.posts.clear()

    def test_stale_green_cache_is_ignored(self):
        self.write('state.json', {'ciCache': {A2: {'ci': 'green'}}})
        self.checks[A2] = [check(), check('failure', id=2)]
        self.assert_aborts('ci_red')

    def test_inherited_green_needs_the_same_tree(self):
        self.repos[self.PT]['items'] = []
        for tree, checks, reason in (('t2', [check()], 'ci_not_proven'), ('t1', [RUNNING], 'ci_not_proven'),
                                     ('t1', [], 'ci_not_proven'), ('t1', [check('failure')], 'ci_red')):
            with self.subTest(tree=tree, checks=checks):
                self.fe_merge(tree, checks)
                self.assert_aborts(reason)
        pr = self.fe_merge('t1', [check()])
        code, out = self.open()
        self.assertEqual((code, out['ci']), (0, {self.BE: ['green', A1], self.FE: ['green_same_tree', pr]}))

    def test_pass_accepts_inherited_green_of_other_tree(self):
        self.repos[self.PT]['items'] = []
        self.fe_merge('t2', [check()])
        self.assert_aborts('ci_not_proven')
        self.repos[self.BE] = self.repo(self.BE, A1, n=2)
        self.cli('pass')
        self.assertEqual((len(self.posts), self.read('status.json')['batches']['Opptests']['reason']), (1, 'threshold'))

    def test_arguments_are_explicit(self):
        be, fe = f'{self.BE}={A1}', f'{self.FE}={A2}'
        for argv in (['--project', 'opptests', '--expect-head', be, '--expect-head', fe],
                     ['--project', 'Opptests'],
                     ['--project', 'Opptests', '--expect-head', be],
                     ['--project', 'Opptests', '--expect-head', be, '--expect-head', be, '--expect-head', fe],
                     ['--project', 'Opptests', '--expect-head', be, '--expect-head', fe, '--expect-head', f'{self.PT}={A3}'],
                     ['--project', 'Opptests', '--expect-head', be, '--expect-head', f'{self.FE}={A2[:7]}'],
                     ['--proj', 'Opptests', '--expect-head', be, '--expect-head', fe]):
            with self.subTest(argv=argv), self.assertRaises(SystemExit) as e:
                self.cli('open', *argv)
            self.assertNotIn(e.exception.code, (0, None))
        self.assertEqual((self.observed, self.posts, self.files()), ([], [], {}))

    def test_existing_batch(self):
        for phase in ('creating', 'reviewing', 'reported', 'discarded'):
            with self.subTest(phase=phase):
                self.write('state.json', {'batches': {'Opptests': batch(phase=phase)}})
                self.assertEqual(self.assert_aborts('batch_exists')['phase'], phase)

    def test_concurrent_open_and_pass(self):
        self.repos[self.PT]['items'] = []
        self.repos[self.BE] = self.repo(self.BE, A1, n=3)  # la pasada también lo abriría
        for rival_cmd in ('open', 'pass'):
            with self.subTest(rival=rival_cmd):
                self.posts.clear()
                for n in self.files():
                    os.remove(os.path.join(self.dir, n))
                args = iqa.build_parser().parse_args(
                    ['pass'] if rival_cmd == 'pass' else
                    ['open', '--project', 'Opptests', '--expect-head', f'{self.BE}={A1}', '--expect-head', f'{self.FE}={A2}'])
                codes, blocked = [], []
                rival = threading.Thread(target=lambda: codes.append(args.fn(args)))

                def on_post():
                    if not blocked:
                        rival.start()
                        rival.join(0.2)
                        blocked.append(rival.is_alive())
                self.on_post = on_post
                out = io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                    first = iqa.main(['open', '--project', 'Opptests', '--expect-head', f'{self.BE}={A1}',
                                      '--expect-head', f'{self.FE}={A2}'])
                    rival.join(10)
                self.assertEqual((first, blocked, len(self.posts)), (0, [True], 1))
                self.assertEqual(codes, [1] if rival_cmd == 'open' else [None])
                self.assertEqual('"batch_exists"' in out.getvalue(), rival_cmd == 'open')

    def test_normal_threshold_unchanged(self):
        self.repos[self.PT]['items'] = []
        self.cli('pass')
        self.assertEqual(self.posts, [])
        self.assertEqual(self.read('status.json')['batches']['Opptests']['reason'], 'below_threshold')
        self.repos[self.BE] = self.repo(self.BE, A1, n=2)
        self.cli('pass')
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.read('status.json')['batches']['Opptests']['reason'], 'threshold')

    def test_later_pass_recognizes_batch(self):
        self.open()
        opened = self.read('state.json')['batches']['Opptests']
        self.repos[self.PT]['items'] = []
        self.cli('pass')
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.read('state.json')['batches']['Opptests'], opened)
        entry = self.read('status.json')['batches']['Opptests']
        self.assertEqual((entry['identifier'], entry['phase'], entry['reason']), ('NSS-1', 'reviewing', 'waiting_run'))

    def test_lost_response_is_resumed_without_duplicate(self):
        self.repos[self.PT]['items'] = []
        self.on_post = mock.Mock(side_effect=RuntimeError('respuesta perdida'))
        code, out = self.open()
        self.assertEqual((code, out['reason'], out['phase']), (1, 'create_failed', 'creating'))
        self.assertEqual(self.open()[1]['reason'], 'batch_exists')
        self.cli('pass')
        b = self.read('state.json')['batches']['Opptests']
        self.assertEqual((len(self.posts), b['phase'], b['identifier']), (1, 'reviewing', 'NSS-1'))


if __name__ == '__main__':
    unittest.main()
