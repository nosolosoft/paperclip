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


if __name__ == '__main__':
    unittest.main()
