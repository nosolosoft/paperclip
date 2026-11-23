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
        self.assertEqual(sim.state['signals'][keys[0]]['route'], 'merge')

    def test_06_excluded(self):
        sim = Sim().tick(snap(issue(ident='NSS-1', status='blocked')), T0)
        self.assertEqual(sim.pending('unblock', T0 + 999 * MIN), [])

    def test_07_interactions(self):
        mk = lambda pol: dict(id='x1', issueId='i1', kind='ask_user_questions', policy=pol, addressee=False)
        sim = Sim().tick(snap(issue(), interactions=[mk('human_only')]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        sim = Sim().tick(snap(issue(), interactions=[mk('anyone')]), T0)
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
        sim.state['signals'][k]['firstDispatchedAt'] = T0 + 1
        sim.state['signals'][k]['dispatchCount'] = 2
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='acted', cause='other', mode='shadow')
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 5 * MIN)
        e = sim.state['signals'][k]
        self.assertEqual(e['firstDispatchedAt'], T0 + 1)
        self.assertEqual(e['dispatchCount'], 2)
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
        # dos disparos sin run -> stuck (contados por update_fire_tracking de verdad)
        fire = dict(at=now - 1000, noRun=0, counted=False)
        s.update_fire_tracking(fire, self.standing(), now)
        self.assertEqual(fire['noRun'], 1)
        s.update_fire_tracking(fire, self.standing(), now)  # ya contado: no suma dos veces
        self.assertEqual(fire['noRun'], 1)
        self.assertEqual(s.decide_fire(self.standing(), 1, dict(fire, at=now - 1000), now + 400), 'fire')
        fire2 = dict(at=now - 1000, noRun=1, counted=False)
        s.update_fire_tracking(fire2, self.standing(), now)
        fire = fire2
        self.assertEqual(fire['noRun'], 2)
        self.assertEqual(s.decide_fire(self.standing(), 1, fire, now), 'stuck:no_run_after_fire')
        self.assertEqual(s.decide_fire(self.standing(lastRunAt=now - 500), 1, fire, now), 'fire')
        s.update_fire_tracking(fire, self.standing(lastRunAt=now - 500), now)
        self.assertEqual(fire['noRun'], 0)
        # sin pendientes
        self.assertEqual(s.decide_fire(self.standing(), 0, None, now), 'wait')
        self.assertEqual(s.decide_fire(self.standing(status='cancelled'), 1, None, now), 'stuck:cancelled')
        # I2: reasignada, oculta, en estado no disparable
        self.assertEqual(s.decide_fire(self.standing(assignedToCeo=False), 1, None, now), 'stuck:not_assigned_to_ceo')
        self.assertEqual(s.decide_fire(self.standing(hidden=True), 1, None, now), 'stuck:hidden')
        self.assertEqual(s.decide_fire(self.standing(status='in_review'), 1, None, now), 'stuck:status_in_review')
        self.assertEqual(s.decide_fire(self.standing(status='backlog'), 1, None, now), 'stuck:status_backlog')


class NewBehaviour(unittest.TestCase):
    def test_c1_busy_blocks_blocked_and_interaction(self):
        mk = dict(id='x1', issueId='i1', kind='ask_user_questions', policy='anyone', addressee=False)
        sim = Sim().tick(snap(issue(status='blocked', agent='a1'), busy=['i1'], interactions=[mk]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        sim.tick(snap(issue(status='blocked', agent='a1'), interactions=[mk]), T0 + MIN)
        self.assertEqual(len(sim.pending('unblock', T0 + MIN)), 2)

    def test_i8_only_question_interactions(self):
        mk = dict(id='x1', issueId='i1', kind='request_confirmation', policy='anyone', addressee=False)
        sim = Sim().tick(snap(issue(), busy=['i1'], interactions=[mk]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])

    def test_c2_dispatch_limit(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        e = sim.state['signals'][k]
        e['firstDispatchedAt'] = T0
        e['dispatchCount'] = s.DISPATCH_MAX
        self.assertEqual(sim.pending('unblock', T0 + MIN), [])
        un = s.build_unattended(sim.state, 'shadow', T0 + MIN, 0, {}, None)
        self.assertEqual([u['reason'] for u in un], ['ceo_timeout'])
        self.assertEqual(s.PENDING_LIMIT['merge'], 2)

    def test_recheck_resets_dispatch_counter(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        e = sim.state['signals'][k]
        e.update(firstDispatchedAt=T0, dispatchCount=3, ack=dict(at=T0, outcome='escalated', cause='other', mode='shadow',
                                                                   recheckAt=T0 + 60))
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 2 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 2 * MIN), [k])
        self.assertEqual(sim.state['signals'][k]['dispatchCount'], 0)

    def test_build_unattended_variants(self):
        cfg = dict(standingIssues={'unblock': dict(identifier='NSS-900')})
        st = s.empty_state()
        st['stuck'] = {'unblock': 'heartbeat.daily_run_limit'}
        st['fireFailures'] = {'merge': 3}
        st['tokenExpiredMtime'] = 5.0
        un = s.build_unattended(st, 'shadow', T0, 2, cfg, None)
        self.assertEqual(sorted(u['reason'] for u in un),
                         ['board_token_expired', 'ceo_stuck', 'config_changed_by_agent', 'fire_failed'])
        # observe: solo config_changed_by_agent
        un = s.build_unattended(st, 'observe', T0, 2, cfg, None)
        self.assertEqual([u['reason'] for u in un], ['config_changed_by_agent'])
        # sinceAt real: el problema persiste, la hora de inicio no se mueve
        first = [u for u in s.build_unattended(st, 'shadow', T0, 0, cfg, None) if u['reason'] == 'ceo_stuck'][0]['sinceAt']
        later = [u for u in s.build_unattended(st, 'shadow', T0 + 3600, 0, cfg, None) if u['reason'] == 'ceo_stuck'][0]['sinceAt']
        self.assertEqual(first, later)
        self.assertEqual(first, s.iso(T0))
        # al resolverse se olvida
        st['stuck'] = {}
        s.build_unattended(st, 'shadow', T0 + 7200, 0, cfg, None)
        self.assertNotIn('stuck:unblock:heartbeat.daily_run_limit', st['since'])

    def test_ceo_timeout_by_time(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k].update(firstDispatchedAt=T0, dispatchCount=1)
        self.assertEqual(s.build_unattended(sim.state, 'shadow', T0 + 44 * MIN, 0, {}, None), [])
        un = s.build_unattended(sim.state, 'shadow', T0 + 46 * MIN, 0, {}, None)
        self.assertEqual([u['reason'] for u in un], ['ceo_timeout'])

    def test_stale_decisions(self):
        sim = Sim().tick(snap(issue(status='in_review', stage='approval', verdict='pass', heads=['h1'], agent='')), T0)
        rows = [('d1', 'NSS-10', 'i1', 'h1', 'in_review'),   # vigente, mismo head
                ('d2', 'NSS-10', 'i1', 'h0', 'in_review'),   # head distinto
                ('d3', 'NSS-11', 'i2', 'h1', 'in_review'),   # sin señal
                ('d4', 'NSS-12', 'i3', 'h1', 'done')]        # mergeada: caduca sola
        self.assertEqual([d['id'] for d in s.stale_decisions(rows, sim.state)], ['d2', 'd3'])

    def test_classify_decisions(self):
        rows = [
            ('ceo.merge_ready', 'resolved', 'ok', '', '', 5),
            ('ceo.merge_ready', 'resolved', 'hold', '', '', 4),
            ('ceo.merge_ready', 'expired', '', 'target_completed', '', 3),
            ('ceo.merge_ready', 'expired', '', 'time', '', 2),            # no cuenta
            ('ceo.merge_ready', 'resolved', 'ok', '', 'true', 9),         # descartada
            ('ceo.merge_not_ready', 'resolved', 'disagree', '', '', 8),
            ('ceo.merge_not_ready', 'expired', '', 'time', '', 7, 'h1', 'done', 'h1'),  # mergeada con el mismo head
            ('ceo.merge_not_ready', 'expired', '', 'time', '', 6, 'h1', 'done', 'h2'),  # otro head: no cuenta
            ('ceo.merge_not_ready', 'resolved', 'ok', '', '', 1),
        ]
        self.assertEqual(s.classify_decisions(rows),
                         [(8, False), (7, False), (5, True), (4, False), (3, True), (1, True)])


class CliTests(unittest.TestCase):
    def setUp(self):
        import json, os, tempfile
        self.tmp = tempfile.mkdtemp()
        self.json = json
        self.env = dict(os.environ)
        os.environ['HOME'] = self.tmp
        os.environ['CEO_SUPERVISOR_STATE_DIR'] = os.path.join(self.tmp, 'state')
        os.environ['CEO_SUPERVISOR_CONFIG'] = os.path.join(self.tmp, 'config.json')
        os.environ['CEO_SUPERVISOR_AUTH'] = os.path.join(self.tmp, 'auth.json')
        co, ceo = '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'
        self.cfg = dict(mode='act', apiBase='http://x', companyId=co, ceoAgentId=ceo, ownerUserId='owner',
                        projects={'33333333-3333-3333-3333-333333333333': 'P'}, standingIssues={})
        json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        json.dump({'credentials': {'http://x': {'token': 'SECRETTOKEN123'}}}, open(os.environ['CEO_SUPERVISOR_AUTH'], 'w'))
        self.body_dir = os.path.join(self.tmp, '.cache', 'ceo-triage', 'run1')
        os.makedirs(self.body_dir)
        self.body = os.path.join(self.body_dir, 'b.md')
        open(self.body, 'w').write('defecto en a.ts:3')
        self.calls = []
        self.row = ['iid', '33333333-3333-3333-3333-333333333333', 'in_review', 'approval', 'pass', 'owner', ENG, 'b' * 40]
        self.orig = (s.q, s.http_request, s.time.sleep)
        s.q = self.fake_q
        s.http_request = self.fake_http
        s.time.sleep = lambda x: None
        self.http_code = 200
        self.agent_status = 'idle'
        self.after = ['todo', ENG]

    def tearDown(self):
        import os, shutil
        s.q, s.http_request, s.time.sleep = self.orig
        for k in ('CEO_SUPERVISOR_STATE_DIR', 'CEO_SUPERVISOR_CONFIG', 'CEO_SUPERVISOR_AUTH'):
            os.environ.pop(k, None)
        os.environ['HOME'] = self.env.get('HOME', '')
        shutil.rmtree(self.tmp, ignore_errors=True)

    def fake_q(self, sql):
        if 'from agents' in sql:
            return [[self.agent_status]]
        if 'from issues i where' in sql:
            return [self.row] if self.row else []
        if 'select status, coalesce(assignee_agent_id' in sql:
            return [self.after]
        return []

    def fake_http(self, method, url, token, body=None, timeout=30):
        self.calls.append((method, url, token, body))
        return self.http_code, {}

    def run_return(self, head='b' * 40, body=None):
        import io, contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = s.main(['return', 'NSS-10', '--head', head, '--body-file', body or self.body])
        return rc, buf.getvalue()

    def test_return_ok_and_dedupe(self):
        rc, _ = self.run_return()
        self.assertEqual(rc, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][3]['executionPolicy'], None)
        self.assertEqual(self.calls[0][2], 'SECRETTOKEN123')
        rc, _ = self.run_return()  # mismo head: rechazado
        self.assertEqual(rc, 4)
        self.assertEqual(len(self.calls), 1)

    def test_return_guards(self):
        import os
        # fuera de ~/.cache/ceo-triage
        outside = os.path.join(self.tmp, 'x.md')
        open(outside, 'w').write('hola')
        self.assertEqual(self.run_return(body=outside)[0], 4)
        # symlink que escapa
        link = os.path.join(self.body_dir, 'l.md')
        os.symlink(outside, link)
        self.assertEqual(self.run_return(body=link)[0], 4)
        # el propio auth.json y credenciales
        for bad in ('x SECRETTOKEN123 y', 'Authorization: Bearer abc', 'ghp_abcdef', 'sk-abcdef'):
            open(self.body, 'w').write(bad)
            self.assertEqual(self.run_return()[0], 4, bad)
        open(self.body, 'w').write('ok')
        # modo
        self.cfg['mode'] = 'shadow'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        self.assertEqual(self.run_return()[0], 4)
        self.cfg['mode'] = 'act'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        # head ajeno, engineer pausado, etapa, participante
        self.assertEqual(self.run_return(head='c' * 40)[0], 4)
        self.agent_status = 'paused'
        self.assertEqual(self.run_return()[0], 4)
        self.agent_status = 'idle'
        self.row[3] = 'review'
        self.assertEqual(self.run_return()[0], 4)
        self.row[3] = 'approval'
        self.row[5] = 'otro'
        self.assertEqual(self.run_return()[0], 4)
        self.assertEqual(self.calls, [])

    def test_return_http_failure_and_unverified(self):
        self.http_code = 500
        self.assertEqual(self.run_return()[0], 5)
        self.assertEqual(s.read_acks(), [])
        self.http_code = 200
        self.after = ['blocked', ENG]  # escrito pero la verificación no cuadra
        self.assertEqual(self.run_return()[0], 6)
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'return']), 1)

    def test_return_timeout_but_applied(self):
        self.http_code = 0
        rc, _ = self.run_return()
        self.assertEqual(rc, 0)
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'return']), 1)

    def test_return_timeout_not_applied(self):
        self.http_code = 0
        self.after = ['in_review', 'x']
        self.assertEqual(self.run_return()[0], 5)
        self.assertEqual(s.read_acks(), [])

    def test_ack_tombstone(self):
        import io, contextlib
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = list(sim.state['signals'])[0]
        sim.tick(snap(), T0 + 2 * MIN)  # el detector borra la clave
        self.assertIn(k, sim.state['tombstones'])
        saved = dict(sim.state['tombstones'][k])
        sim.state['tombstones'][k]['until'] = s.time.time() + 100  # el ack usa el reloj real
        s.save_state(sim.state)
        run = lambda key: s.main(['ack', key, '--outcome', 'acted', '--cause', 'other'])
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(run(k), 0)
            self.assertEqual(run('blocked:zzz:1'), 2)
        lines = s.read_acks()
        self.assertFalse(lines[0].get('stale'))
        self.assertEqual(lines[0]['issueId'], 'i1')
        self.assertTrue(lines[1]['stale'])
        # las lápidas caducan
        sim.state['tombstones'][k] = saved
        sim.tick(snap(), T0 + 2 * MIN + s.TOMBSTONE_SEC + 1)
        self.assertNotIn(k, sim.state['tombstones'])


ENG = '44444444-4444-4444-4444-444444444444'


if __name__ == '__main__':
    unittest.main()
