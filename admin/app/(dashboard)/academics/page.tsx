'use client';

import { useMemo, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Calendar,
  GraduationCap,
  Layers,
  Pencil,
  Plus,
} from 'lucide-react';
import { PageHead } from '@/components/shell/page-head';
import { Card } from '@/components/shared/card';
import { SectionLabel } from '@/components/shared/section-label';
import { TableShell } from '@/components/shared/table-shell';
import { EmptyState } from '@/components/shared/empty-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs } from '@/components/ui/tabs';
import { Menu } from '@/components/ui/dropdown-menu';
import { FacultyForm } from '@/components/forms/faculty-form';
import { ProgrammeForm } from '@/components/forms/programme-form';
import { SubjectForm } from '@/components/forms/subject-form';
import { SemesterForm } from '@/components/forms/semester-form';
import { useModal } from '@/hooks/use-modal';
import {
  useFaculties,
  useProgrammes,
  useSemesters,
  useSubjects,
} from '@/hooks/queries/use-academics';
import { useScopeStore } from '@/stores/scope-store';
import { PROGRAMME_LEVELS } from '@/lib/constants';
import { fmtDate } from '@/lib/utils';
import { nextSemesterAfter, semesterHasEnded } from '@/lib/semester';
import type { Semester } from '@/lib/types';
import type { Tone } from '@/lib/tokens';

/**
 * Academics (impl spec §21) — Facultés / Programmes / Matières / Semestres in
 * one tabbed page. "Ajouter" opens the form matching the active tab; rows and
 * cards open the matching edit form.
 */
type TabKey = 'faculties' | 'programmes' | 'subjects' | 'semesters';

function levelLabel(level: string): string {
  return PROGRAMME_LEVELS.find((l) => l.value === level)?.label ?? level;
}

function semesterTone(label: string | undefined): Tone {
  if (!label) return 'slate';
  if (label.includes('1')) return 'blue';
  if (label.includes('2')) return 'amber';
  return 'slate';
}

function AcademicsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="h-[120px] animate-pulse rounded-[16px] bg-sunken" />
      ))}
    </div>
  );
}

export default function AcademicsPage() {
  const { open } = useModal();
  const [tab, setTab] = useState<TabKey>('faculties');

  // The Context Bar owns Faculté → Programme scoping for the whole portal; this
  // page reads it rather than keeping a second, contradicting filter of its own.
  const facultyId = useScopeStore((s) => s.facultyId);
  const programmeId = useScopeStore((s) => s.programmeId);
  const setFaculty = useScopeStore((s) => s.setFaculty);

  const { data: faculties, isLoading: facultiesLoading } = useFaculties();
  // Unscoped — the per-faculty student totals below need every programme.
  const { data: allProgrammes } = useProgrammes();
  const { data: programmes, isLoading: programmesLoading } = useProgrammes(
    facultyId ?? undefined
  );
  const { data: subjects, isLoading: subjectsLoading } = useSubjects(
    programmeId ? { programme: programmeId } : {}
  );
  const { data: semesters, isLoading: semestersLoading } = useSemesters();

  const visibleFaculties = useMemo(
    () => (faculties ?? []).filter((f) => !facultyId || f.id === facultyId),
    [faculties, facultyId]
  );
  // Subjects are already programme-scoped server-side; a faculty-only scope has
  // to be narrowed here, since /admin/subjects takes no faculty filter.
  const visibleSubjects = useMemo(
    () =>
      (subjects ?? []).filter(
        (s) => programmeId || !facultyId || s.programme?.facultyId === facultyId
      ),
    [subjects, facultyId, programmeId]
  );

  // Faculty student totals — summed from each faculty's programmes, since the
  // faculties endpoint only returns a programme count.
  const studentsByFaculty = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of allProgrammes ?? []) {
      if (!p.facultyId) continue;
      map.set(p.facultyId, (map.get(p.facultyId) ?? 0) + (p._count?.students ?? 0));
    }
    return map;
  }, [allProgrammes]);

  const addForms: Record<TabKey, ReactNode> = {
    faculties: <FacultyForm />,
    programmes: <ProgrammeForm />,
    subjects: <SubjectForm />,
    semesters: <SemesterForm />,
  };

  /*
   * The current semester comes from the API (`isCurrent`, computed from the
   * dates by the backend). A semester that is not current is "À venir" if it
   * starts after the current one and "Terminé" otherwise — ordered against the
   * API's answer, so this page never reads the calendar itself.
   */
  const currentStart = (semesters ?? []).find((s) => s.isCurrent)?.startDate;
  // The current semester has already ended: no semester covers today.
  const staleCurrent = (semesters ?? []).find((s) => s.isCurrent && semesterHasEnded(s));
  const semesterStatus = (s: Semester) =>
    s.isCurrent
      ? 'current'
      : currentStart !== undefined && new Date(s.startDate) > new Date(currentStart)
        ? 'upcoming'
        : 'ended';

  return (
    <>
      <PageHead
        title="Structure académique"
        sub="Facultés, programmes, matières et semestres"
        actions={
          <Button kind="primary" icon={<Plus size={17} />} onClick={() => open(addForms[tab])}>
            Ajouter
          </Button>
        }
      />

      <Tabs<TabKey>
        className="mb-5"
        tabs={[
          { key: 'faculties', label: 'Facultés', count: visibleFaculties.length },
          { key: 'programmes', label: 'Programmes', count: programmes?.length },
          { key: 'subjects', label: 'Matières', count: visibleSubjects.length },
          { key: 'semesters', label: 'Semestres', count: semesters?.length },
        ]}
        active={tab}
        onChange={setTab}
      />

      {/* ─── Facultés ────────────────────────────────────────────────────── */}
      {tab === 'faculties' &&
        (facultiesLoading ? (
          <AcademicsSkeleton />
        ) : visibleFaculties.length === 0 ? (
          <Card pad={0}>
            <EmptyState icon={<BookOpen size={20} />} message="Aucune faculté enregistrée." />
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {visibleFaculties.map((f) => (
              <Card key={f.id} hover onClick={() => open(<FacultyForm faculty={f} />)}>
                <div className="flex items-center gap-3">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[12px] bg-jade-faint font-mono text-[13px] font-bold text-jade-text">
                    {f.code}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[15px] font-bold text-ink">{f.nameFr}</div>
                    <div className="truncate text-[12.5px] text-ink3">Contact · {f.email}</div>
                  </div>
                  <Menu
                    items={[
                      {
                        icon: <Pencil size={15} />,
                        label: 'Modifier',
                        onClick: () => open(<FacultyForm faculty={f} />),
                      },
                      {
                        icon: <Layers size={15} />,
                        label: 'Voir les programmes',
                        // Drives the shared scope so the Context Bar reflects it too.
                        onClick: () => {
                          setFaculty(f.id);
                          setTab('programmes');
                        },
                      },
                    ]}
                  />
                </div>
                <div className="mt-3 flex gap-6 border-t border-hair pt-3">
                  <div>
                    <SectionLabel>Programmes</SectionLabel>
                    <div className="text-[15px] font-extrabold text-ink">
                      {f._count?.programmes ?? 0}
                    </div>
                  </div>
                  <div>
                    <SectionLabel>Étudiants</SectionLabel>
                    <div className="text-[15px] font-extrabold text-ink">
                      {studentsByFaculty.get(f.id) ?? 0}
                    </div>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        ))}

      {/* ─── Programmes ──────────────────────────────────────────────────── */}
      {tab === 'programmes' && (
        <>
          {programmesLoading ? (
            <AcademicsSkeleton />
          ) : (
            <TableShell
              columns={[
                { label: 'Programme' },
                { label: 'Faculté' },
                { label: 'Niveau' },
                { label: 'Étudiants', align: 'end' },
                { label: '', width: 40 },
              ]}
            >
              {(programmes ?? []).length === 0 ? (
                <EmptyState
                  icon={<Layers size={20} />}
                  message="Aucun programme pour cette faculté."
                />
              ) : (
                (programmes ?? []).map((p) => (
                  <div
                    key={p.id}
                    className="flex h-[56px] cursor-pointer items-center border-t border-hair px-4 transition-colors first:border-0 hover:bg-surface2"
                    onClick={() => open(<ProgrammeForm programme={p} />)}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-semibold text-ink">{p.nameFr}</div>
                      <div className="font-mono text-[11px] text-ink3">{p.code}</div>
                    </div>
                    <div className="flex-1">
                      <Badge tone="blue">{p.faculty?.code ?? '—'}</Badge>
                    </div>
                    <div className="flex-1 text-[13px] text-ink2">{levelLabel(p.level)}</div>
                    <div className="flex-1 text-end font-mono text-[12.5px] text-ink">
                      {p._count?.students ?? 0}
                    </div>
                    <div className="flex w-10 shrink-0 justify-end">
                      <Pencil size={14} className="text-ink3" />
                    </div>
                  </div>
                ))
              )}
            </TableShell>
          )}
        </>
      )}

      {/* ─── Matières ────────────────────────────────────────────────────── */}
      {tab === 'subjects' &&
        (subjectsLoading ? (
          <AcademicsSkeleton />
        ) : (
          <TableShell
            columns={[
              { label: 'Matière' },
              { label: 'Code' },
              { label: 'Professeur' },
              { label: 'Semestre' },
              { label: 'Coef', align: 'end' },
              { label: '', width: 40 },
            ]}
          >
            {visibleSubjects.length === 0 ? (
              <EmptyState icon={<GraduationCap size={20} />} message="Aucune matière enregistrée." />
            ) : (
              visibleSubjects.map((s) => (
                <div
                  key={s.id}
                  className="flex h-[56px] cursor-pointer items-center border-t border-hair px-4 transition-colors first:border-0 hover:bg-surface2"
                  onClick={() => open(<SubjectForm subject={s} />)}
                >
                  <div className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-ink">
                    {s.nameFr}
                  </div>
                  <div className="flex-1 font-mono text-[12px] text-ink2">{s.code}</div>
                  <div className="min-w-0 flex-1 truncate text-[13px] text-ink2">
                    {s.professorName || '—'}
                  </div>
                  <div className="flex-1">
                    <Badge tone={semesterTone(s.semester?.label)}>{s.semester?.label ?? '—'}</Badge>
                  </div>
                  <div className="flex-1 text-end font-mono text-[12.5px] text-ink">
                    {s.coefficient}
                  </div>
                  <div className="flex w-10 shrink-0 justify-end">
                    <Pencil size={14} className="text-ink3" />
                  </div>
                </div>
              ))
            )}
          </TableShell>
        ))}

      {/* ─── Semestres ───────────────────────────────────────────────────── */}
      {tab === 'semesters' &&
        (semestersLoading ? (
          <AcademicsSkeleton />
        ) : (semesters ?? []).length === 0 ? (
          <Card pad={0}>
            <EmptyState icon={<Calendar size={20} />} message="Aucun semestre enregistré." />
          </Card>
        ) : (
          <div className="flex flex-col gap-3">
            {staleCurrent && (
              <StaleSemesterNotice semester={staleCurrent} next={nextSemesterAfter(staleCurrent, semesters ?? [])} />
            )}
            {(semesters ?? []).map((s) => (
              <Card key={s.id} className="flex items-center gap-4">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[12px] bg-blue-bg text-blue">
                  <Calendar size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-bold text-ink">
                    {s.label} · {s.academicYear}
                  </div>
                  <div className="font-mono text-[12px] text-ink3">
                    {fmtDate(s.startDate)} → {fmtDate(s.endDate)}
                  </div>
                </div>
                {semesterStatus(s) === 'current' && semesterHasEnded(s) ? (
                  <Badge tone="amber" dot>
                    Terminé · encore utilisé
                  </Badge>
                ) : semesterStatus(s) === 'current' ? (
                  <Badge tone="jade" dot>
                    En cours
                  </Badge>
                ) : semesterStatus(s) === 'upcoming' ? (
                  <Badge tone="blue">À venir</Badge>
                ) : (
                  <Badge tone="slate">Terminé</Badge>
                )}
                <Button kind="ghost" size="sm" onClick={() => open(<SemesterForm semester={s} />)}>
                  Gérer
                </Button>
              </Card>
            ))}
          </div>
        ))}
    </>
  );
}

/**
 * Shown when no semester covers today and the last one is still in use: either
 * the next one is created and starts later, or it still has to be added.
 */
function StaleSemesterNotice({ semester, next }: { semester: Semester; next?: Semester }) {
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-[10px] bg-amber-bg px-3 py-[10px] text-[13px] text-amber-on-tint"
    >
      <AlertTriangle size={15} className="mt-[2px] shrink-0" />
      {next ? (
        <span>
          Aucun semestre ne couvre la date d&apos;aujourd&apos;hui. {next.label} · {next.academicYear} commence le{' '}
          {fmtDate(next.startDate)} ; d&apos;ici là, le portail et l&apos;application utilisent encore{' '}
          {semester.label} · {semester.academicYear}, terminé le {fmtDate(semester.endDate)}.
        </span>
      ) : (
        <span>
          Aucun semestre ne couvre la date d&apos;aujourd&apos;hui. Le portail et l&apos;application utilisent
          encore {semester.label} · {semester.academicYear}, terminé le {fmtDate(semester.endDate)}. Ajoutez le
          semestre suivant pour que les étudiants voient la bonne période.
        </span>
      )}
    </div>
  );
}
