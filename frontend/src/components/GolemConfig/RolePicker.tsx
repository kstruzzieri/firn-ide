import { useEffect, useRef, useState } from 'react';
import type { ModelProjection } from '../../types/golem';
import type { Change, DraftBaseProjection } from '../../types/golemConfig';
import { roleReason } from './routeEdit';
import styles from './GolemConfig.module.css';

interface Props {
  id: string;
  useCase: string;
  value: string | null;
  base: DraftBaseProjection;
  changes: readonly Change[];
  onChoose: (model: ModelProjection | null) => void;
}

export function RolePicker({ id, useCase, value, base, changes, onChoose }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState(false);
  const [cursor, setCursor] = useState<string | null>(value);
  // Reach includes fallback edges. Only direct defaults belong in Routed,
  // even when a new binding still falls back to the displaced role.
  const defaults = new Map(base.routes.map((route) => [route.useCase, route.role]));
  for (const change of changes) {
    if (change.kind === 'route-unassign') defaults.delete(change.useCase);
    if (change.kind !== 'route') continue;
    const target = change.role ?? change.changeRole ?? change.newRole;
    if (target) defaults.set(change.useCase, target);
  }
  const options = base.models.map((model) => {
    const direct = [...defaults].flatMap(([use, role]) => (role === model.role ? [use] : []));
    const parents = base.models.filter((m) => m.fallbacks?.includes(model.role)).map((m) => m.role);
    return {
      model,
      reason: roleReason(base, changes, model, useCase),
      group: direct.length ? 'Routed' : parents.length ? 'Fallback only' : 'Unused',
      usage: direct.length
        ? direct.join(', ')
        : parents.length
          ? 'Fallback for ' + parents.join(', ')
          : '',
    };
  });
  const hidden = options.filter((o) => o.reason).length;
  const groups = ['Routed', 'Fallback only', 'Unused'].map((name) => ({
    name,
    items: options.filter((o) => o.group === name && (show || !o.reason)),
  }));
  const visible = groups.flatMap((g) => g.items);
  const index =
    cursor === null
      ? visible.length
      : Math.max(
          0,
          visible.findIndex((o) => o.model.role === cursor)
        );
  const active = id + '-option-' + index;
  useEffect(() => {
    if (open) list.current?.focus();
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(active)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const choose = (i: number) => {
    if (visible[i]?.reason) return;
    onChoose(visible[i]?.model ?? null);
    close();
  };
  return (
    <div className={styles.rolePicker}>
      <button
        type="button"
        className={styles.button}
        ref={trigger}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          setCursor(value);
          setOpen(!open);
        }}
      >
        Role <code>{value ?? 'New role…'}</code>
      </button>
      {hidden > 0 && (
        <button
          type="button"
          className={styles.button}
          aria-expanded={show}
          aria-controls={open ? id : undefined}
          onClick={() => {
            setShow(!show);
            setOpen(true);
            list.current?.focus();
          }}
        >
          {hidden} {hidden === 1 ? 'role' : 'roles'} cannot serve {useCase} —{' '}
          {show ? 'hide' : 'show'} {hidden === 1 ? 'it' : 'them'}
        </button>
      )}
      {open && (
        <div
          ref={list}
          id={id}
          tabIndex={0}
          role="listbox"
          aria-label="Role"
          className={styles.pickerListbox}
          aria-activedescendant={active}
          onKeyDown={(event) => {
            let next = index;
            switch (event.key) {
              case 'ArrowUp':
                next--;
                break;
              case 'ArrowDown':
                next++;
                break;
              case 'Home':
                next = 0;
                break;
              case 'End':
                next = visible.length;
                break;
              case 'Escape':
                event.stopPropagation();
                close();
                break;
              case 'Enter':
              case ' ':
                choose(index);
                break;
              default:
                return;
            }
            event.preventDefault();
            setCursor(visible[Math.max(0, next)]?.model.role ?? null);
          }}
        >
          {groups.map(
            ({ name, items }) =>
              items.length > 0 && (
                <div key={name} role="group" aria-label={name} className={styles.pickerGroupBlock}>
                  <div className={styles.pickerHeading} aria-hidden="true">
                    {name}
                  </div>
                  {items.map((option) => {
                    const { model, usage, reason } = option;
                    const i = visible.indexOf(option);
                    return (
                      <div
                        key={model.role}
                        role="option"
                        className={styles.pickerOption}
                        id={id + '-option-' + i}
                        aria-selected={value === model.role}
                        aria-disabled={!!reason || undefined}
                        data-active={index === i || undefined}
                        onPointerMove={() => setCursor(model.role)}
                        onClick={() => choose(i)}
                      >
                        <span>
                          <code>{model.role}</code> · {model.modelName} from {model.provider}
                          {usage && ' · ' + usage}
                          {model.description && (
                            <small className={styles.roleLine}>{model.description}</small>
                          )}
                          {reason && <span className={styles.fieldError}>{reason}</span>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )
          )}
          <div
            role="option"
            aria-selected={value === null}
            id={id + '-option-' + visible.length}
            className={styles.pickerOption}
            data-active={index === visible.length || undefined}
            onPointerMove={() => setCursor(null)}
            onClick={() => choose(visible.length)}
          >
            New role…
          </div>
        </div>
      )}
    </div>
  );
}
