import unittest

import supervisor as s

CFG = {'projects': {'P1': 'Proj'}, 'exclude': ['NSS-1']}
T0 = 1_000_000.0
MIN = 60


def issue(iid='i1', ident='NSS-10', status='todo', agent='a1', user='', stage='', verdict='', heads=None, project='P1'):
    return dict(identifier=ident, id=iid, project=project, status=status, agent=agent, user=user, title='t', stage=stage,
                verdict=verdict, returnAgent='eng', heads=heads or [], urls=['u'] if heads else [])


def snap(*issues, busy=(), blockers=None, interactions=(), long_runs=(), epoch=None):
    return dict(issues={i['id']: i for i in issues}, busy=set(busy), blockers=blockers or {}, interactions=list(interactions),
                longRuns=list(long_runs), mergeEpoch=epoch or {}, standing={}, configRevs=0)


class Sim:
    """Simula pasadas del detector sin BD."""

    def __init__(self, mode='shadow', acks=None):
        self.state = s.empty_state()
        self.mode = mode
        self.acks = acks or []

    def tick(self, sn, t, mode=None):
        c = s.compute_signals(sn, self.state, t, CFG)
        s.apply_lifecycle(self.state, c, self.acks, t, mode or self.mode)
        return self

    def pending(self, route, t):
        return [k for k, _ in s.pending_signals(self.state, route, t)]


class Signals(unittest.TestCase):
    def test_01_stall_after_20_min(self):
        sim = Sim().tick(snap(issue()), T0)
        sim.tick(snap(issue()), T0 + 19 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 19 * MIN), [])
        sim.tick(snap(issue()), T0 + 21 * MIN)
        keys = sim.pending('unblock', T0 + 21 * MIN)
        self.assertEqual(len(keys), 1)
        self.assertTrue(keys[0].startswith('stall:i1:todo|a1|:'))

    def test_02_queued_run_no_signal(self):
        sim = Sim()
        for m in (0, 21, 60):
            sim.tick(snap(issue(), busy=['i1']), T0 + m * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 60 * MIN), [])

    def test_03_open_blocker_no_signal(self):
        bl = {'i1': [('NSS-9', 'in_progress')]}
        sim = Sim()
        for m in (0, 60):
            sim.tick(snap(issue(status='todo'), blockers=bl), T0 + m * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 60 * MIN), [])
        sim.tick(snap(issue(status='blocked'), blockers=bl), T0 + 120 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 180 * MIN), [])

    def test_04_blocked(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        self.assertEqual(len(sim.pending('unblock', T0)), 1)
        bl = {'i1': [('NSS-9', 'done')]}
        sim2 = Sim().tick(snap(issue(status='blocked'), blockers=bl), T0)
        self.assertEqual(sim2.pending('unblock', T0 + 9 * MIN), [])
        sim2.tick(snap(issue(status='blocked'), blockers=bl), T0 + 11 * MIN)
        self.assertEqual(len(sim2.pending('unblock', T0 + 11 * MIN)), 1)

    def test_05_merge_settle_and_epoch(self):
        i = issue(status='in_review', stage='approval', verdict='pass', heads=['h1'], agent='')
        sim = Sim().tick(snap(i, epoch={'P1': 100}), T0)
        self.assertEqual(sim.pending('merge', T0 + 5 * MIN), [])
        self.assertEqual(len(sim.pending('merge', T0 + 11 * MIN)), 1)
        k1 = sim.pending('merge', T0 + 11 * MIN)[0]
        self.assertEqual(sim.state['signals'][k1]['detail']['mergeEpoch'], 100)
        sim.tick(snap(i, epoch={'P1': 200}), T0 + 12 * MIN)
        keys = sim.pending('merge', T0 + 12 * MIN)
        self.assertEqual(keys, [])
        keys = sim.pending('merge', T0 + 23 * MIN)
        self.assertEqual(len(keys), 1)
        self.assertNotEqual(keys[0], k1)
        self.assertNotIn('unblock', sim.state['signals'][keys[0]]['route'])

    def test_06_excluded(self):
        sim = Sim().tick(snap(issue(ident='NSS-1', status='blocked')), T0)
        self.assertEqual(sim.pending('unblock', T0 + 999 * MIN), [])

    def test_07_interactions(self):
        mk = lambda pol: dict(id='x1', issueId='i1', kind='ask', policy=pol, addressee=False)
        sim = Sim().tick(snap(issue(), busy=['i1'], interactions=[mk('human_only')]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        sim = Sim().tick(snap(issue(), busy=['i1'], interactions=[mk('anyone')]), T0)
        self.assertEqual(sim.pending('unblock', T0), ['interaction:x1'])

    def test_08_loop(self):
        acks = [dict(type='ack', outcome='acted', issueId='i1', kind='blocked', at=T0 - 3600) for _ in range(2)]
        sim = Sim(acks=acks).tick(snap(issue(status='blocked', agent='')), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        un = s.build_unattended(sim.state, 'shadow', T0, 0, {}, None)
        self.assertEqual([u['reason'] for u in un], ['loop'])
        # acks fuera de 24 h no cuentan
        old = [dict(type='ack', outcome='acted', issueId='i1', kind='blocked', at=T0 - 90000) for _ in range(2)]
        sim = Sim(acks=old).tick(snap(issue(status='blocked', agent='')), T0)
        self.assertEqual(len(sim.pending('unblock', T0)), 1)

    def test_09_recheck(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='noop', cause='other', mode='shadow', recheckAt=T0 + 30 * MIN)
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 10 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 10 * MIN), [])
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 31 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 31 * MIN), [k])

    def test_10_switch_to_act_voids_noop_acks(self):
        sim = Sim(mode='shadow').tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='noop', cause='other', mode='shadow')
        sim.tick(snap(issue(status='blocked', agent='')), T0 + MIN, mode='shadow')
        self.assertEqual(sim.pending('unblock', T0 + MIN), [])
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 2 * MIN, mode='act')
        self.assertEqual(sim.pending('unblock', T0 + 2 * MIN), [k])

    def test_12_lifecycle_keeps_ack_and_dispatch(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k]['dispatchedAt'] = T0 + 1
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='acted', cause='other', mode='shadow')
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 5 * MIN)
        e = sim.state['signals'][k]
        self.assertEqual(e['dispatchedAt'], T0 + 1)
        self.assertEqual(e['ack']['outcome'], 'acted')
        self.assertEqual(e['firstSeen'], T0)
        sim.tick(snap(), T0 + 6 * MIN)
        self.assertNotIn(k, sim.state['signals'])


class Fire(unittest.TestCase):
    def standing(self, **kw):
        d = dict(route='unblock', id='s1', identifier='NSS-900', status='done', live=False, lastWake=None, lastRunAt=None)
        d.update(kw)
        return d

    def test_11_decide_fire(self):
        now = 10 * 86400 + 3600.0
        # blocked sin run -> fire
        self.assertEqual(s.decide_fire(self.standing(status='blocked'), 1, None, now), 'fire')
        # run vivo -> wait
        self.assertEqual(s.decide_fire(self.standing(live=True), 1, None, now), 'wait')
        # intervalo mínimo
        self.assertEqual(s.decide_fire(self.standing(), 1, dict(at=now - 100), now), 'wait')
        self.assertEqual(s.decide_fire(self.standing(), 1, dict(at=now - 400), now), 'fire')
        # wake skipped posterior al disparo -> stuck, mientras sea el mismo día UTC
        fire = dict(at=now - 600)
        st = self.standing(lastWake=dict(status='skipped', reason='heartbeat.daily_run_limit', at=now - 590))
        self.assertEqual(s.decide_fire(st, 1, fire, now), 'stuck:heartbeat.daily_run_limit')
        self.assertEqual(s.decide_fire(st, 1, fire, now + 86400), 'fire')
        # dos disparos sin run -> stuck
        fire = dict(at=now - 1000, noRun=2)
        self.assertEqual(s.decide_fire(self.standing(), 1, fire, now), 'stuck:no_run_after_fire')
        self.assertEqual(s.decide_fire(self.standing(lastRunAt=now - 500), 1, fire, now), 'fire')
        # sin pendientes
        self.assertEqual(s.decide_fire(self.standing(), 0, None, now), 'wait')
        self.assertEqual(s.decide_fire(self.standing(status='cancelled'), 1, None, now), 'stuck:cancelled')


if __name__ == '__main__':
    unittest.main()
