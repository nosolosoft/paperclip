import unittest

import academy_sync as s

H = 3600
NOW = 1_800_000_000.0
CFG = dict(s.DEFAULTS, enabled=True, companyId='c', ownerUserId='u', projectId='p', committerEmail='e@x',
           expiry={'date': '2027-01-10', 'unlessIssueDone': 'NSS-1052'},
           repos=[{'repo': 'o/be', 'mirror': '/m/be'}, {'repo': 'o/fe', 'mirror': '/m/fe'}])
T, S, OLD_T = 't' * 40, 's' * 40, 'o' * 40
GREEN = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'SUCCESS'}]
RUNNING = [{'name': 'ci', 'status': 'IN_PROGRESS', 'conclusion': ''}]
RED = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'FAILURE'}]


def iso_ago(sec):
    return s.iso(NOW - sec)


def pr(first_parent=T, rollup=GREEN, age=H):
    return {'number': 9, 'headRefOid': 'h' * 40, 'createdAt': iso_ago(age), 'statusCheckRollup': rollup,
            'firstParent': first_parent}


def obs(contained=False, forbidden=(), pr_=None, conflicts=(), repo='o/be'):
    return {'repo': repo, 'target': T, 'source': S, 'contained': contained, 'forbidden': list(forbidden),
            'pr': pr_, 'merge': {'tree': 'x' * 40, 'conflicts': list(conflicts)}}


def act(o, st=None, cfg=CFG, expiry_done=None):
    return s.decide(o, st or {'repos': {}}, cfg, NOW, expiry_done)['action']


class Decide(unittest.TestCase):
    def test_01_disabled(self):
        self.assertEqual(act(obs(), cfg=dict(CFG, enabled=False)), 'none')

    def test_02_expired_unless_issue_done(self):
        self.assertEqual(act(obs(contained=True), expiry_done=False), 'expired')
        self.assertEqual(act(obs(contained=True), expiry_done=True), 'none')

    def test_03_up_to_date(self):
        self.assertEqual(act(obs(contained=True)), 'none')

    def test_04_forbidden_paths_block_even_with_green_pr(self):
        self.assertEqual(act(obs(forbidden=['opptests_api/migrations/0130_x.py'], pr_=pr())), 'blocked_forbidden')

    def test_05_rebuild_when_target_moved(self):
        self.assertEqual(act(obs(pr_=pr(first_parent=OLD_T))), 'rebuild')
        self.assertEqual(act(obs(pr_=pr(first_parent=OLD_T), conflicts=['a.py'])), 'report_conflict')

    def test_06_wait_ci_running(self):
        self.assertEqual(act(obs(pr_=pr(rollup=RUNNING))), 'wait_ci')

    def test_07_no_checks_within_grace(self):
        self.assertEqual(act(obs(pr_=pr(rollup=[], age=5 * 60))), 'wait_ci')

    def test_08_no_checks_after_grace(self):
        self.assertEqual(act(obs(pr_=pr(rollup=[], age=30 * 60))), 'fast_forward')

    def test_09_red(self):
        self.assertEqual(act(obs(pr_=pr(rollup=RED))), 'report_red')

    def test_10_green(self):
        self.assertEqual(act(obs(pr_=pr())), 'fast_forward')

    def test_11_min_interval(self):
        st = {'repos': {'o/be': {'lastOpenedAt': NOW - 2 * H}}}
        self.assertEqual(act(obs(), st), 'wait_interval')
        st = {'repos': {'o/be': {'lastOpenedAt': NOW - 25 * H}}}
        self.assertEqual(act(obs(), st), 'open_pr')

    def test_12_conflict_without_pr(self):
        self.assertEqual(act(obs(conflicts=['src/a.html'])), 'report_conflict')

    def test_13_open_pr(self):
        self.assertEqual(act(obs()), 'open_pr')


def d(action):
    return {'action': action, 'reason': ''}


class Reconcile(unittest.TestCase):
    def test_blocked_repo_holds_the_other(self):
        out = s.reconcile({'be': d('blocked_forbidden'), 'fe': d('open_pr')})
        self.assertEqual(out['be']['action'], 'blocked_forbidden')
        self.assertEqual(out['fe']['action'], 'hold_peer')

    def test_both_green_fast_forward(self):
        out = s.reconcile({'be': d('fast_forward'), 'fe': d('fast_forward')})
        self.assertEqual([v['action'] for v in out.values()], ['fast_forward', 'fast_forward'])
        out = s.reconcile({'be': d('fast_forward'), 'fe': d('none')})
        self.assertEqual(out['be']['action'], 'fast_forward')

    def test_green_waits_for_peer_ci(self):
        out = s.reconcile({'be': d('fast_forward'), 'fe': d('wait_ci')})
        self.assertEqual(out['be']['action'], 'hold_peer')
        self.assertEqual(out['fe']['action'], 'wait_ci')


if __name__ == '__main__':
    unittest.main()
