# Playbook CEO: triaje de merge

Te ha despertado el detector con un comentario en tu tarea permanente «Supervisión CEO: triaje de merge». Cada señal es una tarea `in_review` en etapa `approval` con QA PASS y una o más PRs. Tu trabajo es dejar un veredicto sobre el head exacto. **Nunca apruebas la etapa ni mergeas con `gh` directamente**: en modo `shadow` mergea Manu; en modo `act` mergeas solo con `SUP merge` tras un veredicto `LISTA`. Responde en español.

`SUP` = `python3 /home/manu/proyectos/paperclip/ops-local/ceo-supervisor/supervisor.py`

## 0. Despertar por Decisión

Las decisiones del propietario decididas sin `ack-decision` final llegan como señales `kind: "decision"` en `SUP pending --route merge` (`ceo.merge_approval`, primero en la lista, con `detail.decision` = vista completa) y en `--route unblock` (`ceo.owner_action`). No dependas del wake `decision_decided` (puede llegar `skipped`). Trátalas **antes** que cualquier otra señal. Para una `ceo.owner_action` sigue la sección 0 de `/home/manu/proyectos/paperclip/ops-local/ceo-supervisor/playbooks/desbloqueo.md` (`claimed` → ejecutar `action.patch` → `acted`/`noop`; si `executable` es `false`: comentario con el motivo en la tarea, `ceo.owner_action` solo si el propietario debe rehacer la elección, y `noop`; respeta `capabilities.decisionApply`). Para una `ceo.merge_approval` (`detail.decision.ruleKey`):

- `chosenOptionId` = `merge` o `merge_tasks` y `executable` = `true`: `SUP ack-decision <id> --outcome claimed`; luego `SUP merge <NSS-n> --head <head de la decisión> --approved-decision <id>` (los códigos 0/6/4/5 de la sección 4, paso 5, y nunca `gh pr merge` tú). Con 0 o 6: si `action.createTasks` es `true`, crea las tareas de `metadata.proposedTasks` de esa Decisión (sección 9, «Tareas propuestas»); después Decisión `ceo.merged` (sección 9, con las tareas creadas en el `body`) y `SUP ack-decision <id> --outcome acted`. Si el merge no se hace, no crees las tareas. Con `4` porque **el head de la PR cambió** desde la aprobación (la PR integró la rama base o hubo commits nuevos) o porque **la PR tiene conflicto con la rama base** (Paperclip ya devuelve la tarea al Engineer para integrarlo: no hace falta nada del propietario): **no crees `ceo.owner_action`** ni preguntes al propietario; comenta en la tarea «Aprobación sobre `<head7>` superada (<head nuevo | conflicto con la base>): se repite el triaje cuando el head nuevo pase QA», `SUP ack-decision <id> --outcome noop --note "<head cambiado|conflicto>"` y deja que la señal del head nuevo siga el flujo normal (veredicto y una `ceo.merge_approval` nueva si es LISTA). Si hay conflicto pero la tarea **no** volvió al Engineer (sigue `in_review` sin run), devuélvela con `SUP return` (sección 4). Con cualquier otro `4` (CI rojo, caducada…) o `5`: comenta en la tarea por qué no se mergeó, crea `ceo.owner_action` con la explicación (solo `self`/`skip`) y `SUP ack-decision <id> --outcome noop --note "<motivo>"`. Con `4` y `retry: true` en la salida: igual, el propietario decide si reintenta.
- `SUP merge` sale con `4` y `waitingFor` (la Decisión tiene `metadata.after`: hay PRs previas de la misma tarea sin mergear): no se mergeó nada ni se gastó la aprobación, pero la Decisión ya está `claimed` y no se volverá a avisar de ella. Si la Decisión de la PR previa ya está elegida `merge` y aparece en `pending`, trátala antes (en este run) y repite este merge. Si no: comenta en la tarea «Espero al merge de <repo>#<n> (orden acordado)», `SUP ack-decision <id> --outcome noop --note "espera a <repo>#<n>"` y no crees `ceo.owner_action`. Cuando la previa se mergee, el cambio de `mergeEpoch` reabre la señal y el retriaje emite una `ceo.merge_approval` nueva para esta PR (la anterior ya está decidida, no cuenta como abierta).
- `hold`, descartada o caducada, o `executable` = `false`: comenta en la tarea el motivo, crea `ceo.owner_action` solo si el propietario debe rehacer la elección, y `SUP ack-decision <id> --outcome noop --note "<reason>"` (si no está ya registrada). No uses `SUP ack` con la clave `decision:<id>`: la señal se cierra con `ack-decision`.

Después continúa con la sección 1.

## 1. Inicio

1. Ejecuta `SUP pending --route merge`. Las señales `decision` (primero) se tratan antes que las demás, según la sección 0.
2. Lee `mode`. Con `"observe"`: `PATCH` de tu tarea propia a `done` («modo observe») y termina.
3. Si el comando sale con código 3 (`detector parado`): comenta eso en tu tarea propia, ciérrala a `done` y termina.
   Código de salida 2 de `ack` sobre una señal en la que ya actuaste: es normal (el detector la cerró mientras actuabas). No reintentes ni escales por ello.
4. Cancela cada entrada de `staleDecisions`: `POST /api/decisions/<id>/cancel` con cuerpo `{}`. Si el servidor rechaza la cancelación, déjala (caduca a las 48 h) y sigue.
5. Trata las señales que devuelve `pending` (como máximo 2); las restantes (`remaining`) quedan sin `ack` y se vuelven a disparar (como máximo 3 avisos por señal; después pasa a «sin atender»).

Credencial: solo `Authorization: Bearer $PAPERCLIP_API_KEY` y `X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` contra `$PAPERCLIP_API_URL`. Prohibido leer `~/.paperclip/auth.json`.

## 2. Procedimiento

Sigue `~/.omp/agent/commands/merge-pr.md`, **secciones 1, 2 y 3 enteras** (la sección 3 incluye sus siete comprobaciones numeradas: tarea, CI, QA Paperclip sobre este head, mergeabilidad real con `git merge-tree`, ancestría/dependencias, spec contra el diff, defectos reales), para las PRs de `detail.prUrls`. El fichero del comando no se edita. Sustituciones:

- **Credencial.** La del agente (la de la sección 1). Donde el comando dice «token de board», usa la tuya.
- **Repo y PR.** Los de la señal (`--repo owner/repo` y número de `detail.prUrls`). No enumeres todas las PRs abiertas, salvo para simular la cadena de merge (`merge-tree` por pares) entre las candidatas de la misma señal o del mismo repo.
- **Skills de proyecto**, por ruta. Léela y aplica sus checks adicionales:
  - PathTimes (repo `nosolosoft/pathtime`): `~/.omp/agent/managed-skills/pathtimes-review-open-prs-against-paperclip/SKILL.md`
  - OppTests (repos de OppTests): `~/.omp/agent/managed-skills/triage-opptests-open-prs-against-paperclip/SKILL.md`
  El lanzador solo te lista skills `paperclip*`; el resto se leen por ruta.
- **Caché.** No leas ni escribas `/tmp/merge-pr-*.md`. La caché de veredictos es `detail.previousVerdict`.
- **Sin `ask`.** Lo que el comando preguntaría al propietario va en la Decisión.
- **Secciones 4 (desbloqueo) y 5 (informe) del comando: no se aplican.** El desbloqueo lo cubre la ruta `unblock` y el informe es el comentario más la Decisión.
- **Temporales y worktrees** en `~/.cache/ceo-triage/<PAPERCLIP_RUN_ID>/`, no en `/tmp`. Bórralos al terminar; `git -C <checkout> status --short` de cada checkout debe quedar como estaba. Todo runtime o test, en un worktree temporal; nada de `pkill`/`killall`.
- **Revisores.** Un subagente `reviewer` por PR, y pase `adversarial` cuando lo exija la skill o el diff toque pagos, cuotas, concurrencia, auth o migraciones. Si la herramienta de subagentes no está disponible: si el diff tiene hasta 900 líneas, léelo entero tú y anota «sin revisor independiente»; si es mayor, veredicto `NO_REVISADA`.
- **Rama de integración.** Es la `defaultRef` del workspace del proyecto (en OppTests se integra en `develop`, no en `master`); nunca la asumas.

Una señal puede cubrir varias PRs: el veredicto vale solo si todas cumplen. El veredicto vale únicamente para el head citado.

`detail.prs` trae una entrada por PR (`head`, `url`, `repo`, `pr`) y `detail.verdicts` el último veredicto y la Decisión de cada head: trabaja PR a PR con ellos.

## 3. Retriaje con el mismo head

Todo lo que sigue se aplica **por head** cuando hay varias PRs (`detail.prs`): lee `detail.verdicts[<head>]` (último veredicto y Decisión de ese head) en lugar de `previousVerdict`, que solo recuerda el último ack de la tarea.

Si `detail.previousVerdict.head` coincide con el head actual y solo cambió `mergeEpoch` (se mergeó algo en el proyecto): repite solo `git merge-tree` contra la base actual y la simulación de cadena.

- Si el veredicto no cambia: con `previousVerdict.verdict` `NO_LISTA`, `SUP ack <key> --outcome noop --cause verdict_unchanged --verdict NO_LISTA --head <sha>`, sin comentario ni Decisión. Con `LISTA` y `merge` = `auto` y sin merge previo de ese head (`SUP merge` lo rechaza con 4 «ya se mergeó»): **ve al paso 5 de la sección 4** con el ack `--verdict LISTA --head <sha> --recheck-min 60` previo, sin comentario ni Decisión nuevos. Con `LISTA` y `merge` = `approval`: no crees otra `ceo.merge_approval` si hay una abierta para ese head (el mismo `staleDecisions` ya cancela las de otro head; también cancela la de una PR dependiente cuyo `after` cita un head que ya no es vigente: se emite otra tras el retriaje); `SUP ack <key> --outcome noop --cause verdict_unchanged --verdict LISTA --head <sha> --decision-id <detail.verdicts[<head>].decisionId>` (conserva el enlace a la Decisión abierta). En otro caso, `SUP ack <key> --outcome noop --cause verdict_unchanged --verdict LISTA --head <sha>`.
- Si cambia: cancela la Decisión anterior (`POST /api/decisions/<previousVerdict.decisionId>/cancel` con `{}`) y sigue como veredicto nuevo (secciones 4 a 6). Si el head cambió, `staleDecisions` ya incluye la `ceo.merge_approval` vieja: se cancela en la sección 1 y se emite una nueva tras el retriaje.

## 4. Veredicto `LISTA`

`SUP pending` devuelve `capabilities`; `merge` es `false`, `"approval"` o `"auto"` (false en modo `shadow`). Las siete comprobaciones de la sección 3 del comando superadas sobre el head exacto. En este orden, **por cada head** (una señal con varias PRs repite todo por head):

1. Comentario en la tarea: `POST /api/issues/<id>/comments` con el cuerpo «Comentario de veredicto LISTA» de la sección 9.
2. `SUP ack <key> --outcome commented --cause merge_ready --verdict LISTA --head <sha> --recheck-min 60` (con `merge` = `auto` es obligatorio antes de mergear: `SUP merge` exige que el **último** veredicto de **ese head** sea LISTA y de menos de 2 h, y que ninguna otra PR de la tarea tenga uno distinto de LISTA; el `--recheck-min 60` evita perder la señal si el run muere). Con `merge` = `approval` el ack es el mismo **sin** `--recheck-min` (el veredicto no caduca para la aprobación).
3. **`merge` = `false` (modo `shadow` o `capabilities.merge=false`):** Decisión `ceo.merge_ready` (sección 9), **después** del comentario; `SUP ack <key> --outcome commented --cause merge_ready --verdict LISTA --head <sha> --decision-id <id>`. Manu mergea.
4. **`merge` = `approval`:** si ya hay una `ceo.merge_approval` abierta para este head (`detail.verdicts[<head>].decisionId`), no crees otra. Si no, Decisión `ceo.merge_approval` (sección 9), **después** del comentario; `SUP ack <key> --outcome commented --cause merge_ready --verdict LISTA --head <sha> --decision-id <id>`. **No mergees.** El merge ocurre solo cuando el propietario elija `merge` (sección 0).
5. **`merge` = `auto`:** `SUP merge <NSS-n> --head <sha>` (comprueba modo/capacidad, QA PASS, head vigente de la PR, OPEN, rama base = `defaultRef` del workspace, MERGEABLE, ≥1 check y todos verdes, sin bloqueadores abiertos, sin `hold` del propietario, último veredicto LISTA <2 h, un solo merge por head, máx. 10 en 24 h; con `UNKNOWN` reintenta 3×20 s; NUNCA ejecutes `gh pr merge` tú). Códigos de salida:
   - `0`: mergeada y puerta de QA/merge cerrada. Decisión informativa `ceo.merged` (sección 9) y `SUP ack <key> --outcome acted --cause merge_ready --verdict LISTA --head <sha> --decision-id <id>`.
   - `6`: mergeada, pero la puerta no se cerró en 120 s. **No reintentes.** Decisión `ceo.merged` y el mismo `ack` con `--note "merge escrito, puerta sin cerrar (exit 6)"`.
   - `4` con `retry: true` en la salida (checks pendientes o mergeabilidad `UNKNOWN`): no hay Decisión; `SUP ack <key> --outcome noop --cause merge_ready --verdict LISTA --head <sha> --recheck-min 20 --note "<motivo>"` (la señal vuelve en 20 min y se reintenta).
   - Otro `4` (guarda no cumplida) o `5` (fallo de `gh`): no se ha mergeado nada. Comportamiento de `shadow`: Decisión `ceo.merge_ready` (Manu mergea) y `SUP ack … --decision-id <id> --note "<salida de merge>"`.
   - Varias PRs: `SUP merge` por cada head, la previa primero. La que depende de otra lleva `--after <head de la previa>` (repetible) y `SUP merge` la rechaza con `4` y `waitingFor` mientras la previa no esté MERGED en su rama de integración: trátalo como un `retry` (`ack … --recheck-min 20`, sin Decisión). Cada head es independiente: si uno falla con 4/5, no mergees los que dependen de él (`--after`); los demás siguen y el fallido vuelve al comportamiento de `shadow`.

## 5. Veredicto `NO_LISTA`

Defecto confirmado con file:line, CI rojo, conflicto con la base o criterio incumplido. Causa del `ack`: `merge_defect`, `merge_conflict` o `merge_ci_red` (para criterio incumplido, `merge_defect`).

- **Capacidad `return` inactiva (modo `shadow` o `capabilities.return=false`):**
  1. Comentario en la tarea (`POST /api/issues/<id>/comments`) con el veredicto y los defectos.
  2. Decisión `ceo.merge_not_ready` con `metadata.returned=false`.
  3. `SUP ack <key> --outcome commented --cause <merge_defect|merge_conflict|merge_ci_red> --verdict NO_LISTA --head <sha> --decision-id <id>`
- **Capacidad `return` activa:**
  1. Escribe el cuerpo en un fichero (en `~/.cache/ceo-triage/<PAPERCLIP_RUN_ID>/`). El cuerpo dice: defectos con file:line (o check fallido con nombre y URL, o ficheros en conflicto de merge-tree), «el QA PASS anterior deja de valer», misma rama y misma PR, `merge` de la base en la rama sin rebase y nuevo handoff.
  2. `SUP return <NSS-n> --head <sha> --body-file <ruta>`. No comentes aparte: el `PATCH` del comando ya lleva el comentario («**Triaje de merge (CEO): NO LISTA**» + tu cuerpo).
  3. Decisión `ceo.merge_not_ready` con `metadata.returned=true` y `body` con «devuelta al Engineer <nombre>».
  4. `SUP ack <key> --outcome acted --cause <merge_defect|merge_conflict|merge_ci_red> --verdict NO_LISTA --head <sha> --decision-id <id>`
  5. Si `return` falla con código 4 o 5 (nada escrito) o la capacidad `return` está inactiva: comentario en la tarea con el veredicto (los defectos, no una ruta) y Decisión `ceo.owner_action` cuyo `body` **incluye el texto íntegro del cuerpo de la devolución** (`~/.cache/ceo-triage/<RUN_ID>/` se borra al cerrar); después `SUP ack <key> --outcome escalated --cause <la misma causa> --verdict NO_LISTA --head <sha> --decision-id <id> --recheck-min 4320 --note "<salida de return>"`. Si el error de `return` menciona `final_participant_required` o la tarea ya está `blocked`: no reintentes nunca.
  6. Si `return` sale con código 6 (escrito, verificación dudosa): **no comentes ni escales**; la tarea ya se devolvió. Sigue con los pasos 3 y 4 y anota el 6 en `--note` del `ack`.

## 6. Veredicto `NO_REVISADA`

Sin tiempo, sin revisor, sin repo local o git < 2.38. Decisión `ceo.owner_action` y:

`SUP ack <key> --outcome escalated --cause merge_not_reviewed --verdict NO_REVISADA --decision-id <id> --recheck-min 4320`

## 7. Reglas

- Nunca `PATCH status:"in_review"`, ni cambies la configuración, instrucciones o permisos de ningún agente.
- Nunca `gh pr merge` ni push directo, no comentes en GitHub, no despliegues. No entres en Netcup. El único merge permitido es `SUP merge` (capacidad `merge` activa, veredicto `LISTA` ya registrado con `ack`; con `capabilities.merge=approval`, solo con `--approved-decision` de una `ceo.merge_approval` elegida `merge` por el propietario: nunca mergees por iniciativa propia). Nunca leas el token de board: las acciones de board solo por `SUP return|merge|cancel-run`, y solo si su capacidad está activa.
- Nunca apruebes la etapa de aprobación ni la cierres a `done`.
- El veredicto vale solo para el head citado.
- No toques una tarea con run vivo.
- Presupuesto por run: **16 unidades** de escritura en tareas ajenas (el servidor permite 20 y los rechazos también cuentan): `PATCH` con `comment` = 2, `PATCH` sin `comment` = 1, comentario = 1, respuesta de interacción = 1, `PUT` de documento = 1; los rechazos 403/409/422 también gastan; crear o cancelar una Decisión no gasta. Un `supervisor.py return` gasta 2. Al llegar a 16, o ante un 429: deja las señales restantes sin `ack` y cierra. No repitas una llamada rechazada: escala con una Decisión.
- Respuestas al crear una Decisión: 201 creada; 409 por reutilizar `idempotencyKey` con otro contenido (cancela la anterior y crea con la clave más el sufijo `:r2`); 429 al superar 50 abiertas (anótalo en `--note` y sigue sin Decisión).

## 8. Cierre

1. `ack` de cada señal tratada.
2. Limpia `~/.cache/ceo-triage/<PAPERCLIP_RUN_ID>/`, referencias `refs/triage/pr<N>` y worktrees; comprueba `git status --short` de cada checkout.
3. `PATCH` de tu tarea propia a `done` con una tabla `PR | tarea | head | veredicto | evidencia`.

## 9. Plantillas

Comentario de veredicto `LISTA`:

```markdown
**Triaje de merge (CEO): LISTA**
- PR: <url> · head `<sha de 40>` · base `<rama>` @ `<sha>`
- CI: <verde, n/n> · QA Paperclip sobre este head: PASS
- merge-tree: limpio · cadena con <otras PRs>: <limpia | orden sugerido>
- Criterios: <n>/<n> comprobados contra el diff
- Revisión: <reviewer | adversarial | sin revisor independiente> · avisos no bloqueantes: <«ninguno» o la lista de abajo>

Avisos no bloqueantes (uno por línea; omite la sección si no hay):
- <aviso, con file:line> → **Tarea: sí** — «<título propuesto>» (<proyecto>, prioridad <low|medium>; <qué fallo concreto evita o qué aporta>) | **Tarea: no** — <motivo en pocas palabras>

`gh pr merge <N> -R <owner/repo> --merge --match-head-commit <sha de 40>`
```

**Listón para proponer tarea: alto.** Un aviso no bloqueante no es importante por serlo. Propón «sí» solo si se cumple todo: (1) describe un defecto o riesgo concreto y comprobado en el código (no «podría», «convendría», «por si acaso»); (2) tiene consecuencia real para usuarios, datos, seguridad, coste o para el siguiente cambio que toque ese código; (3) no lo atiende ya otra tarea abierta (búscala antes con `GET /api/companies/$PAPERCLIP_COMPANY_ID/issues?q=<palabras clave>`) ni otra PR del lote. Estilo, nombres, refactors opcionales, tests «extra», documentación menor, hipótesis sin reproducir y mejoras de gusto: siempre «no». Ante la duda, «no». Lo normal es que la mayoría de triajes tengan cero tareas propuestas. No crees tú la tarea en el triaje: el propietario decide. Las propuestas van en el `body` de `ceo.merge_approval`/`ceo.merge_ready`/`ceo.merged` (es el comentario de veredicto) y, con veredicto NO LISTA, para los avisos que no sean defectos devueltos.

Cada «Tarea: sí» va también, estructurada, en `metadata.proposedTasks` de `ceo.merge_approval`: `[{"title": "…", "projectId": "<uuid del proyecto de la tarea triada>", "priority": "low|medium", "description": "<aviso con file:line, por qué importa, criterio de aceptación verificable, «Origen: triaje CEO de NSS-n / PR #N @ head7»>"}]` (máx. 3; si salen más, quédate con las 3 de más impacto). Sin propuestas: `metadata.proposedTasks` = `[]` y **sin** la opción `merge_tasks`.

Tareas propuestas (al elegir el propietario `merge_tasks` y mergear con 0/6): por cada entrada, `POST $PAPERCLIP_API_URL/api/companies/$PAPERCLIP_COMPANY_ID/issues` con `{"title", "description", "priority", "projectId", "status": "backlog", "parentId": null}`, sin assignee (no despierta a nadie; el propietario la asigna cuando quiera). `"parentId": null` es obligatorio: si se omite, el servidor la cuelga de tu tarea propia (NSS-999/NSS-1000) y una hija abierta bloquea la tarea permanente. Nunca la enlaces a la tarea permanente (ni `parentId` ni `blockedByIssueIds`); la trazabilidad va en la línea «Origen» de la descripción. Antes, repite la búsqueda de duplicados; si ya existe una abierta equivalente, no la crees y anótalo. Lista los NSS creados en un comentario de la tarea triada y en el `body` de `ceo.merged`.

Creación de Decisiones: `POST $PAPERCLIP_API_URL/api/companies/$PAPERCLIP_COMPANY_ID/decisions` con la credencial del agente. El esquema es estricto: ninguna clave fuera de estas.

`ceo.merge_ready` (caduca sola al mergear por el efecto `strict` de `hold`). Se crea **después** del comentario de veredicto: el efecto `strict` compara el `updatedAt` de la tarea con el de la creación.
Una por PR: con varias PRs, `heads` y la clave llevan el head de **esa** PR (con los heads de todas, la clave de una PR colisionaría con la de la otra y daría 409).

```json
{"title": "Lista para mergear: NSS-947 · nosolosoft/pathtime#197",
 "body": "<el comentario de veredicto>",
 "ruleKey": "ceo.merge_ready",
 "idempotencyKey": "ceo.merge_ready:<issueId>:<head de esta PR>:<mergeEpoch>",
 "expiresAt": "<ahora + 48 h, ISO>",
 "continuationPolicy": "none",
 "metadata": {"issueId": "<uuid>", "identifier": "NSS-947", "heads": "<head de esta PR>", "signalKey": "<key>"},
 "options": [
  {"id": "ok", "label": "Enterado, la mergeo", "style": "primary", "effects": []},
  {"id": "hold", "label": "No mergear todavía", "style": "default",
   "effects": [{"type": "comment_on_issue", "targetIssueId": "<uuid de la tarea>", "staleness": "strict",
     "bodyMarkdown": "Propietario: no mergear todavía (respuesta al veredicto LISTA del CEO sobre `<sha>`)."}]}]}
```

`ceo.merge_not_ready`:

```json
{"title": "No lista: NSS-948 · nosolosoft/pathtime#196 — <motivo en 8 palabras>",
 "body": "<defectos con file:line; si returned=true: «devuelta al Engineer <nombre>»>",
 "ruleKey": "ceo.merge_not_ready",
 "idempotencyKey": "ceo.merge_not_ready:<issueId>:<heads>",
 "expiresAt": "<ahora + 48 h>", "continuationPolicy": "none",
 "metadata": {"issueId": "…", "identifier": "…", "heads": "…", "signalKey": "…", "returned": true},
 "options": [
  {"id": "ok", "label": "Enterado", "style": "primary", "effects": []},
  {"id": "disagree", "label": "No estoy de acuerdo", "style": "default", "effects": []}]}
```

`ceo.merged` (modo `act`, informativa, tras `SUP merge` con salida 0 o 6; en lugar de `ceo.merge_ready`):

```json
{"title": "Mergeada: NSS-947 · nosolosoft/pathtime#197",
 "body": "<el comentario de veredicto + resultado de `SUP merge` (puerta cerrada: sí/no)>",
 "ruleKey": "ceo.merged",
 "idempotencyKey": "ceo.merged:<issueId>:<head de esta PR>",
 "expiresAt": "<ahora + 24 h>", "continuationPolicy": "none",
 "metadata": {"issueId": "<uuid>", "identifier": "NSS-947", "heads": "<head de esta PR>", "signalKey": "<key>"},
 "options": [
  {"id": "ok", "label": "Enterado", "style": "primary", "effects": []},
  {"id": "disagree", "label": "No debió mergearse", "style": "default", "effects": []}]}
```

`ceo.merge_approval` (capacidad `merge` = `approval`; pide al propietario permiso para mergear; **no se mergea** al crearla). Se crea **después** del comentario de veredicto. Si el propietario elige `merge`, te despierta con `decision_decided` (sección 0):

```json
{"title": "¿Mergear? NSS-947 · nosolosoft/pathtime#197",
 "body": "<el comentario de veredicto>",
 "ruleKey": "ceo.merge_approval",
 "idempotencyKey": "ceo.merge_approval:<issueId>:<head>",
 "expiresAt": "<ahora + 72 h, ISO>",
 "continuationPolicy": "wake_origin_agent",
 "metadata": {"issueId": "<uuid>", "identifier": "NSS-947", "head": "<sha de 40>", "repo": "nosolosoft/pathtime", "pr": 197, "signalKey": "<key>", "after": [], "proposedTasks": []},
 "options": [
  {"id": "merge", "label": "Mergear", "style": "primary", "effects": []},
  {"id": "merge_tasks", "label": "Mergear y crear las <n> tareas propuestas", "style": "default", "effects": []},
  {"id": "hold", "label": "No mergear", "style": "default",
   "effects": [{"type": "comment_on_issue", "targetIssueId": "<uuid de la tarea>", "staleness": "strict",
     "bodyMarkdown": "Propietario: no mergear (respuesta al veredicto LISTA del CEO sobre `<sha>`)."}]}]}
```

Incluye la opción `merge_tasks` **solo** si `proposedTasks` no está vacío; con una sola tarea, etiqueta «Mergear y crear la tarea propuesta».

Tareas con varias PRs (`detail.prs` con más de una entrada): **una `ceo.merge_approval` por PR**, cada una con su `head`, `repo`, `pr` y su propio comentario y veredicto. No cierres el triaje de la señal sin Decisión (o veredicto `NO_LISTA`/`NO_REVISADA`) de cada entrada de `detail.prs`; solo se omite una PR que ya esté MERGED en GitHub. Orden: si una PR depende de otra de la misma señal (el frontend consume endpoints o campos nuevos del backend: compruébalo en el diff y en la cadena simulada), su Decisión lleva `metadata.after` = `["<head de la PR previa>"]` y el título «(después del backend)»; la previa lleva «(mergear primero)» y `after` vacío. `SUP merge` lee `after` de la Decisión aprobada y no mergea mientras la previa no esté MERGED en su rama de integración. Sin dependencia real, `after` queda vacío y cualquier orden vale. `after` solo admite heads de QA de la misma tarea.

`ceo.owner_action` (con «Aplicar recomendación»; solo cuando la acción la puedes ejecutar tú con tu credencial —`PATCH` de estado/assignee/comentario, respuesta de interacción, `PUT` de documento— o con un subcomando `SUP`):

```json
{"title": "Necesita tu acción: NSS-960 — <qué, en 8 palabras>",
 "body": "<qué pasa, evidencia, opciones exactas con la recomendada marcada, comando o enlace>",
 "ruleKey": "ceo.owner_action",
 "idempotencyKey": "ceo.owner_action:<signal key>",
 "expiresAt": "<ahora + 72 h>", "continuationPolicy": "wake_origin_agent",
 "metadata": {"issueId": "…", "identifier": "…", "signalKey": "…",
   "actions": {
     "apply": {"issueId": "<uuid>", "patch": {"status": "todo", "comment": "<comentario exacto>"}},
     "alt1": {"issueId": "<uuid>", "patch": {"assigneeAgentId": "<uuid>", "status": "todo", "comment": "<comentario exacto>"}}}},
 "options": [
  {"id": "apply", "label": "Aplicar recomendación: <texto concreto, máx. 80 caracteres>", "style": "primary", "effects": []},
  {"id": "alt1", "label": "<alternativa concreta>", "style": "default", "effects": []},
  {"id": "alt2", "label": "<segunda alternativa, opcional>", "style": "default", "effects": []},
  {"id": "self", "label": "Lo hago yo", "style": "default", "effects": []}]}
```

Reglas: máximo dos alternativas (`alt1`, `alt2`); cada opción distinta de `self` lleva su entrada en `metadata.actions` con **solo** `issueId`, `expect` y `patch` (ver la plantilla de `desbloqueo.md` §10: `expect` = `{status, assigneeAgentId}` actuales; el `patch` solo admite `status` `todo`|`blocked`, `assigneeAgentId`, `comment`, `unblockDescriptor`). Si solo el propietario puede actuar (Netcup, producto sin respuesta concreta, nada que encaje en un `PATCH`): solo `self` («Lo hago yo», primary) y `skip` («Ahora no»), sin `actions` y con `continuationPolicy: "none"`.

Respuestas: 201 creada; 409 por reutilizar `idempotencyKey` con otro contenido (cancelar la anterior y crear con la clave más el sufijo `:r2`); 429 al superar 50 abiertas (anotar en `--note` y seguir sin Decisión).
