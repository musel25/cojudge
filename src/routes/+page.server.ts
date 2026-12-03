import {
    discoverCourses,
    loadMergedProblemSummaries,
    orderProblemsForCourse,
    selectCourse
} from '$lib/server/courseCatalog';
import {
    ensureUserContentSeeded,
    getBundledCoursesDir,
    getBundledProblemsDir,
    getContentRoot,
    getCourseSources,
    getCoursesDir,
    getProblemsDir,
    getProblemSources
} from '$lib/server/contentPaths';
import { existsSync } from 'node:fs';
import { env } from '$env/dynamic/private';
import { LEARNING_PATH_COURSE_IDS } from '$lib/learningPath';
import type { PageServerLoad } from './$types';

async function resolveContentDir(userDir: string, bundledDir: string): Promise<string> {
    await ensureUserContentSeeded();
    return existsSync(userDir) ? userDir : bundledDir;
}

function profileHomeCourse(profileId?: string): string | undefined {
    const raw = env.COJUDGE_PROFILE_HOME_COURSES;
    if (!profileId || !raw) return undefined;
    try {
        const assignments: unknown = JSON.parse(raw);
        if (assignments && typeof assignments === 'object' && Object.hasOwn(assignments, profileId)) {
            const course = (assignments as Record<string, unknown>)[profileId];
            if (typeof course === 'string') return course;
        }
    } catch {
        return undefined;
    }
}

export const load: PageServerLoad = async ({ url, parent }) => {
    const coursesDir = await resolveContentDir(getCoursesDir(), getBundledCoursesDir());
    // Merge user (~/cojudge) and bundled content so newly shipped problems
    // still appear even before the next seed pass copies them over.
    const [userCourses, bundledCourses] = await Promise.all([
        discoverCourses(coursesDir),
        coursesDir === getBundledCoursesDir() ? Promise.resolve([]) : discoverCourses(getBundledCoursesDir())
    ]);
    const courses = [...userCourses];
    for (const c of bundledCourses) {
        if (!courses.some((existing) => existing.id === c.id)) courses.push(c);
    }
    // Keep LeetCode 1000 (the catch-all archive) as the last tab.
    courses.sort((a, b) =>
        (a.id === 'leetcode-1000' ? 1 : 0) - (b.id === 'leetcode-1000' ? 1 : 0) ||
        a.id.localeCompare(b.id));
    const assignedCourseId = profileHomeCourse((await parent()).progressProfile?.id);
    const assignedCourse = courses.find((course) => course.id === assignedCourseId);
    const homeCourses = assignedCourse ? [assignedCourse] : courses;
    const selectedCourse = assignedCourse ?? selectCourse(homeCourses, url.searchParams.get('course'));

    // Single pass over every problem (user copy wins, bundled fills gaps) and
    // without `statement.md`: statements were ~2/3 of the old `__data.json`
    // and are only needed for text search, which fetches them lazily per
    // course from /api/course-statements on the first search keystroke.
    // This load runs on every course-tab navigation, so it must stay lean.
    const allProblems = await loadMergedProblemSummaries(getProblemsDir(), getBundledProblemsDir());
    const problems = selectedCourse
        ? orderProblemsForCourse(selectedCourse.info, allProblems)
        : [];

    // Label user content: `custom` (only in ~/cojudge) or `modified`
    // (differs from the bundled copy) so the UI can badge overrides.
    // Sources are only resolved for the visible course. The full modified
    // inventory for Manage Problems is served lazily by
    // GET /api/content/modified instead of on every navigation.
    const selectedIds = [...new Set(problems.map((problem) => problem.id))];
    const [courseSources, problemSources] = await Promise.all([
        getCourseSources(homeCourses.map((course) => course.id)),
        getProblemSources(selectedIds)
    ]);
    const problemsWithSource = problems.map((problem) => ({
        ...problem,
        source: problemSources[problem.id] ?? 'bundled'
    }));

    // Bookmark lookups need the full catalog (bookmarks can span courses), but
    // without statements to keep the payload small. Problems from the selected
    // course reuse their source so badges still render in the Bookmarks view.
    const allProblemsWithSource = (assignedCourse ? problems : allProblems)
        .map((problem) => ({
            ...problem,
            source: problemSources[problem.id] as 'custom' | 'modified' | 'bundled' | undefined
        }))
        .toSorted((a, b) => (a.title || '').localeCompare(b.title || ''));

    return {
        // `"hidden": true` in courseinfo.json only sets the default; each viewer
        // chooses the visible tabs in the "Lists" menu (stored in the browser).
        courses: homeCourses.map((course) => ({
            id: course.id, title: course.info.title, source: courseSources[course.id] ?? 'bundled',
            hidden: course.info.hidden === true,
            ...(LEARNING_PATH_COURSE_IDS.has(course.id) ? {
                problemIds: orderProblemsForCourse(course.info, allProblems).map((problem) => problem.id)
            } : {})
        })),
        focusedCourse: !!assignedCourse,
        selectedCourseId: selectedCourse?.id ?? null,
        selectedCourseInfo: selectedCourse?.info ?? null,
        problems: problemsWithSource,
        // Full catalog so the client can resolve bookmarked problems that
        // live in a different course than the one currently selected.
        allProblems: allProblemsWithSource,
        // Absolute path of the user-editable content folder (~/cojudge by
        // default), shown in the "Manage Problems" popup.
        contentDir: getContentRoot()
    };
};
