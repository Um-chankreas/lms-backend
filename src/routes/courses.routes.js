
const express = require('express');
const { summarize: summarizeTeaching } = require('../utils/teachingProgress');
const router = express.Router();

const isStaff = (user) => ['teacher', 'admin', 'super_admin'].includes(user?.role);
const supabase = require('../config/supabase');
const { authenticateToken, optionalAuth, isStudent, hasRole } = require('../middleware/auth');
const { hasCourseAccess, ensureEnrolled, isSubscriptionActive } = require('../utils/access');
const { awardXp, XP_VALUES } = require('../utils/xp');
const { starsForScore } = require('../utils/progress');
const { OPEN_PROGRESSION } = require('../config/progression');
const { GUEST_FREE_STEPS } = require('../utils/guest');
const { v4: uuidv4 } = require('uuid');

/**
 * POST /api/courses
 * Create a new course. A teacher owns whatever they create; an admin/super
 * admin creates ON BEHALF OF a teacher, so they must name one via
 * `teacher_id` — there's no "ownerless" course.
 */
router.post('/', authenticateToken, hasRole('teacher', 'admin', 'super_admin'), async (req, res) => {
  try {
    const { title, description, category, color, icon, cover_image, is_free, is_published } = req.body;

    // Validation
    if (!title) {
      return res.status(400).json({
        success: false,
        error: 'Course title is required'
      });
    }

    let teacherId = req.user.userId;
    if (req.user.role !== 'teacher') {
      teacherId = req.body.teacher_id;
      if (!teacherId) {
        return res.status(400).json({ success: false, error: '`teacher_id` is required' });
      }
      const { data: teacher } = await supabase
        .from('users').select('id, role').eq('id', teacherId).maybeSingle();
      if (!teacher || teacher.role !== 'teacher') {
        return res.status(400).json({ success: false, error: '`teacher_id` must be an existing teacher' });
      }
    }

    const classCode = Math.random().toString(36).substring(2, 8).toUpperCase();

    // Create course
    const courseId = uuidv4();
    const { data: newCourse, error } = await supabase
      .from('courses')
      .insert({
        id: courseId,
        teacher_id: teacherId,
        title,
        description: description || '',
        category: category || 'General',
        color: color || '#667eea',           // NEW! Color field
        icon: icon || '📚',                   // NEW! Icon field
        cover_image: cover_image || null,    // NEW! Cover image
        code: classCode,                      // NEW! Auto-generated code
        is_free: typeof is_free === 'boolean' ? is_free : false,
        is_published: typeof is_published === 'boolean' ? is_published : true,
        created_at: new Date()
      })
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({
      success: true,
      message: 'Course created successfully',
      data: {
        course: newCourse,
        classCode: classCode,                 // NEW! Return class code
        joinUrl: `/join/${classCode}`
      }
    });
  } catch (error) {
    console.error('Course creation error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to create course: ' + error.message
    });
  }
});

/**
 * GET /api/courses
 * Get all courses
 * - Teachers see their own courses
 * - Students and guests see every class not hidden (is_published = false)
 */
router.get('/', optionalAuth, async (req, res) => {
  try {
    let query = supabase
      .from('courses')
      .select('*, course_enrollments(count), lessons(count), students:course_enrollments(enrolled_at, users(id, name, avatar_url))')
      .order('enrolled_at', { ascending: true, referencedTable: 'students' })
      .limit(2, { referencedTable: 'students' });

    // Teachers see only their courses
    if (req.user?.role === 'teacher') {
      query = query.eq('teacher_id', req.user.userId);
    } else if (!['admin', 'super_admin'].includes(req.user?.role)) {
      // Students and guests don't see classes staff have hidden.
      query = query.neq('is_published', false);
    }

    const { data: courses, error } = await query.order('created_at', { ascending: false });

    if (error) throw error;

    // Flatten the embedded aggregates: a total student_count plus a short
    // preview list of up to 2 students.
    const coursesWithCounts = (courses || []).map(({ course_enrollments, lessons, students, ...course }) => ({
      ...course,
      student_count: course_enrollments?.[0]?.count || 0,
      lessons_count: lessons?.[0]?.count || 0,
      // Names and photos of students are for staff only. This route is open to
      // visitors who never signed in, so everyone else gets just the count.
      students: isStaff(req.user) ? (students || []).map(s => s.users).filter(Boolean) : []
    }));

    res.json({
      success: true,
      data: { courses: coursesWithCounts, total: coursesWithCounts.length }
    });
  } catch (error) {
    console.error('Courses fetch error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch courses: ' + error.message
    });
  }
});

/**
 * GET /api/courses/overview
 * What the "My Classes" side column shows a teacher (admins see every class):
 *   schedule   what happens in the next 7 days (Cambodia time): recurring live
 *              slots, one-off scheduled live classes and assignment deadlines
 *   attention  things worth a look: assignments due today, practice questions
 *              with no explanation, classes with no lessons yet
 * Must stay above `/:id`, or "overview" would be read as a course id.
 */
const TZ = 'Asia/Phnom_Penh';
const ymdOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
// Cambodia has no daylight saving, so the offset is always +07:00.
const instantOf = (ymd, hhmm) => new Date(`${ymd}T${String(hhmm).slice(0, 5)}:00+07:00`);
const dowOf = (ymd) => new Date(`${ymd}T12:00:00+07:00`).getUTCDay();
const timeOf = (d) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);

router.get('/overview', authenticateToken, hasRole('teacher', 'admin', 'super_admin'), async (req, res) => {
  try {
    const isAdminUser = ['admin', 'super_admin'].includes(req.user.role);
    let courseQuery = supabase.from('courses').select('id, title, category, teacher_id, course_enrollments(count), lessons(count)');
    if (!isAdminUser) courseQuery = courseQuery.eq('teacher_id', req.user.userId);
    const { data: courseRows, error: courseError } = await courseQuery;
    if (courseError) throw courseError;

    const courses = (courseRows || []).map(c => ({
      id: c.id, title: c.title, category: c.category,
      students: c.course_enrollments?.[0]?.count || 0,
      lessons: c.lessons?.[0]?.count || 0,
    }));
    const courseById = Object.fromEntries(courses.map(c => [c.id, c]));
    const courseIds = courses.map(c => c.id);
    if (courseIds.length === 0) return res.json({ success: true, data: { schedule: [], attention: [] } });

    const now = new Date();
    const today = ymdOf(now);
    const days = Array.from({ length: 7 }, (_, i) => ymdOf(new Date(now.getTime() + i * 24 * 3600e3)));
    const windowEnd = new Date(now.getTime() + 7 * 24 * 3600e3);

    const [{ data: slots }, { data: liveRows }, { data: assignmentRows }] = await Promise.all([
      supabase.from('class_schedules').select('id, course_id, days_of_week, start_time, end_time').eq('is_active', true).in('course_id', courseIds),
      supabase.from('live_classes').select('id, course_id, title, scheduled_at').eq('status', 'scheduled').in('course_id', courseIds)
        .gte('scheduled_at', new Date(now.getTime() - 30 * 60e3).toISOString()).lte('scheduled_at', windowEnd.toISOString()),
      supabase.from('assignments').select('id, course_id, title, due_date, closed_at').eq('status', 'published').in('course_id', courseIds)
        .not('due_date', 'is', null).gte('due_date', now.toISOString()).lte('due_date', windowEnd.toISOString()),
    ]);

    const items = [];
    for (const ymd of days) {
      for (const slot of slots || []) {
        if (!(slot.days_of_week || []).includes(dowOf(ymd))) continue;
        const start = instantOf(ymd, slot.start_time);
        const end = instantOf(ymd, slot.end_time);
        if (end < now) continue; // already over today
        const course = courseById[slot.course_id];
        items.push({ kind: 'live', id: `${slot.id}:${ymd}`, at: start.toISOString(), time: timeOf(start), course_id: slot.course_id, title: course?.title || 'Live class', category: course?.category || null, can_start: Math.abs(start - now) < 60 * 60e3 || (start <= now && end >= now) });
      }
    }
    for (const lc of liveRows || []) {
      const start = new Date(lc.scheduled_at);
      items.push({ kind: 'live', id: lc.id, live_class_id: lc.id, at: start.toISOString(), time: timeOf(start), course_id: lc.course_id, title: lc.title, category: courseById[lc.course_id]?.category || null, can_start: Math.abs(start - now) < 60 * 60e3 });
    }
    for (const a of (assignmentRows || []).filter(a => !a.closed_at)) {
      const due = new Date(a.due_date);
      items.push({ kind: 'assignment', id: a.id, at: due.toISOString(), time: timeOf(due), course_id: a.course_id, title: a.title, category: courseById[a.course_id]?.category || null });
    }
    items.sort((x, y) => new Date(x.at) - new Date(y.at));
    const schedule = items.map(i => ({ ...i, date: ymdOf(new Date(i.at)) }));

    // ── needs attention ──
    const attention = [];

    // 1. assignments due today
    const dueToday = (assignmentRows || []).filter(a => !a.closed_at && ymdOf(new Date(a.due_date)) === today);
    if (dueToday.length) {
      const { data: subs } = await supabase.from('assignment_submissions').select('assignment_id').in('assignment_id', dueToday.map(a => a.id));
      const submittedBy = {};
      (subs || []).forEach(s => { submittedBy[s.assignment_id] = (submittedBy[s.assignment_id] || 0) + 1; });
      for (const a of dueToday) {
        attention.push({ type: 'assignment_due', tone: 'amber', title: `${a.title} due today ${timeOf(new Date(a.due_date))}`, detail: `${submittedBy[a.id] || 0} of ${courseById[a.course_id]?.students || 0} submitted`, course_id: a.course_id, assignment_id: a.id });
      }
    }

    // 2. practice questions with no explanation, grouped by unit
    const { data: quizRows } = await supabase.from('quizzes').select('id, course_id, lesson_id, unit_id').in('course_id', courseIds).not('unit_id', 'is', null);
    if (quizRows?.length) {
      const quizById = Object.fromEntries(quizRows.map(q => [q.id, q]));
      const { data: bare } = await supabase.from('quiz_questions').select('quiz_id').in('quiz_id', quizRows.map(q => q.id)).or('explanation.is.null,explanation.eq.');
      const perUnit = {};
      (bare || []).forEach(r => { const q = quizById[r.quiz_id]; if (q) perUnit[q.unit_id] = (perUnit[q.unit_id] || 0) + 1; });
      const worst = Object.entries(perUnit).sort((a, b) => b[1] - a[1]).slice(0, 2);
      if (worst.length) {
        const unitIds = worst.map(([id]) => id);
        const { data: unitRows } = await supabase.from('lesson_units').select('id, title, lesson_id, lessons(title)').in('id', unitIds);
        const unitById = Object.fromEntries((unitRows || []).map(u => [u.id, u]));
        for (const [unitId, count] of worst) {
          const u = unitById[unitId];
          attention.push({ type: 'missing_explanations', tone: 'slate', title: `${count} question${count === 1 ? '' : 's'} without explanation`, detail: [u?.lessons?.title, u?.title].filter(Boolean).join(' · '), lesson_id: u?.lesson_id, unit_id: unitId });
        }
      }
    }

    // 3. classes with no lessons
    for (const c of courses.filter(c => c.lessons === 0)) {
      attention.push({ type: 'no_lessons', tone: 'slate', title: `${c.title} has no lessons`, detail: c.students > 0 ? `${c.students} student${c.students === 1 ? ' is' : 's are'} waiting` : 'Add a lesson to get started', course_id: c.id });
    }

    res.json({ success: true, data: { schedule, attention, today } });
  } catch (error) {
    console.error('Courses overview error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch overview: ' + error.message });
  }
});

/**
 * GET /api/courses/:id
 * Get course details with lessons
 */
// Wrong-code lookups per user, so a class code (6 letters/digits) can't be guessed by hammering this.
const codeMisses = new Map(); // userId -> { n, resetAt }
const CODE_MISS_LIMIT = 15;
const CODE_MISS_WINDOW_MS = 10 * 60 * 1000;

/**
 * GET /api/courses/by-code/:code
 * What a class invite link (https://web.romduolscholars.com/open/join/<CODE>) shows before the
 * student joins: the class, its teacher and size, and whether they are already in. Joining itself
 * is the normal POST /api/courses/:id/enroll. Hidden (unpublished) classes can't be joined by code.
 */
router.get('/by-code/:code', authenticateToken, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    if (!/^[A-Za-z0-9]{4,12}$/.test(code)) {
      return res.status(404).json({ success: false, code: 'CODE_NOT_FOUND', error: 'Class code not found' });
    }

    const now = Date.now();
    const miss = codeMisses.get(req.user.userId);
    if (miss && miss.resetAt > now && miss.n >= CODE_MISS_LIMIT) {
      return res.status(429).json({ success: false, error: 'Too many tries. Please wait a few minutes.' });
    }

    const { data: course, error } = await supabase
      .from('courses')
      .select('id, title, category, color, icon, cover_image, code, is_published, teacher:users!courses_teacher_id_fkey(name), course_enrollments(count)')
      .ilike('code', code)
      .maybeSingle();
    if (error) throw error;

    if (!course || course.is_published === false) {
      const m = miss && miss.resetAt > now ? miss : { n: 0, resetAt: now + CODE_MISS_WINDOW_MS };
      m.n += 1;
      codeMisses.set(req.user.userId, m);
      return res.status(404).json({ success: false, code: 'CODE_NOT_FOUND', error: 'Class code not found' });
    }

    const { data: mine } = await supabase
      .from('course_enrollments').select('id')
      .eq('course_id', course.id).eq('student_id', req.user.userId).maybeSingle();

    res.json({
      success: true,
      data: {
        course: {
          id: course.id,
          title: course.title,
          category: course.category,
          color: course.color,
          icon: course.icon,
          cover_image: course.cover_image,
          teacher_name: course.teacher?.name || null,
          student_count: course.course_enrollments?.[0]?.count || 0,
          already_enrolled: !!mine
        }
      }
    });
  } catch (error) {
    console.error('Course by code error:', error);
    res.status(500).json({ success: false, error: 'Failed to look up the class code' });
  }
});

router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const { id } = req.params;

    // Get course
    const { data: course, error: courseError } = await supabase
      .from('courses')
      .select('*')
      .eq('id', id)
      .single();

    if (courseError || !course) {
      return res.status(404).json({
        success: false,
        error: 'Course not found'
      });
    }

    // Get lessons
    const { data: lessons, error: lessonsError } = await supabase
      .from('lessons')
      .select('*')
      .eq('course_id', id)
      .order('order_number', { ascending: true })
      .order('created_at', { ascending: true });

    if (lessonsError) throw lessonsError;

    // Get teacher info
    const { data: teacher } = await supabase
      .from('users')
      .select('id, name, email,avatar_url')
      .eq('id', course.teacher_id)
      .single();

    // Any student viewing a course counts as engaging with it — see
    // ensureEnrolled for why this must run before hasCourseAccess.
    await ensureEnrolled({ supabase, course, user: req.user });

    // A course-wide pass (free course, owning teacher, or enrolled student)
    // unlocks every lesson; otherwise each lesson falls back to its own
    // is_free flag (paid course with free preview lessons).
    const courseAccess = await hasCourseAccess({ supabase, course, user: req.user });

    // Number of enrolled students in this class, plus a preview of up to 2
    const { count: studentCount } = await supabase
      .from('course_enrollments')
      .select('id', { count: 'exact', head: true })
      .eq('course_id', id);

    // Staff only: this route is open to visitors who never signed in.
    const { data: studentPreviewRows } = isStaff(req.user)
      ? await supabase
        .from('course_enrollments')
        .select('enrolled_at, users:student_id (id, name, avatar_url)')
        .eq('course_id', id)
        .order('enrolled_at', { ascending: true })
        .limit(2)
      : { data: [] };
    const studentPreview = (studentPreviewRows || []).map(r => r.users).filter(Boolean);

    let completedLessonIds = new Set();
    if (req.user?.role === 'student' && lessons.length > 0) {
      const { data: completions } = await supabase
        .from('lesson_completions')
        .select('lesson_id')
        .eq('student_id', req.user.userId)
        .in('lesson_id', lessons.map(l => l.id));

      completedLessonIds = new Set((completions || []).map(c => c.lesson_id));
    }

    // Lightweight quiz metadata per lesson — id/title/status/question count
    // only. Full questions (and correct_answer) stay behind GET
    // /api/quizzes/:id, fetched only when the student actually opens one.
    const quizzesByLesson = {};
    if (lessons.length > 0) {
      // Chapter-level quizzes only. Per-unit practice quizzes (unit_id set) are
      // managed from the chapter reader, not this list.
      let quizQuery = supabase
        .from('quizzes')
        .select('id, lesson_id, unit_id, title, status, quiz_questions(count)')
        .eq('course_id', id)
        .not('lesson_id', 'is', null)
        .is('unit_id', null);

      if (req.user?.role !== 'teacher') {
        quizQuery = quizQuery.eq('status', 'published');
      }

      const { data: quizzes } = await quizQuery;

      (quizzes || []).forEach(quiz => {
        if (!quizzesByLesson[quiz.lesson_id]) quizzesByLesson[quiz.lesson_id] = [];
        quizzesByLesson[quiz.lesson_id].push({
          id: quiz.id,
          title: quiz.title,
          status: quiz.status,
          unit_id: quiz.unit_id || null,
          total_questions: quiz.quiz_questions?.[0]?.count || 0
        });
      });
    }

    // Per-chapter numbers for the teacher's lesson list: how many units it has
    // and what share of the enrolled students have finished it.
    const statsByLesson = {};
    if (['teacher', 'admin', 'super_admin'].includes(req.user?.role) && lessons.length > 0) {
      const lessonIds = lessons.map(l => l.id);
      const [{ data: unitRows }, { data: doneRows }] = await Promise.all([
        supabase.from('lesson_units').select('lesson_id').in('lesson_id', lessonIds),
        supabase.from('lesson_completions').select('lesson_id').in('lesson_id', lessonIds),
      ]);
      lessonIds.forEach(lid => { statsByLesson[lid] = { unit_count: 0, finished: 0 }; });
      (unitRows || []).forEach(u => { statsByLesson[u.lesson_id].unit_count += 1; });
      (doneRows || []).forEach(d => { statsByLesson[d.lesson_id].finished += 1; });
      lessonIds.forEach((lid) => {
        const st = statsByLesson[lid];
        st.finished_percent = studentCount ? Math.min(100, Math.round((st.finished / studentCount) * 100)) : 0;
        delete st.finished;
      });
    }

    const materialsBase = `${process.env.SUPABASE_URL}/storage/v1/object/public/course-materials/`;
    const lessonsWithAccess = lessons.map(lesson => {
      const unlocked = courseAccess || lesson.is_free;
      return {
        ...lesson,
        locked: !unlocked,
        completed: completedLessonIds.has(lesson.id),
        file_url: unlocked && lesson.file_url ? materialsBase + lesson.file_url : null,
        video_url: unlocked && lesson.video_url ? materialsBase + lesson.video_url : null,
        thumbnail_url: lesson.thumbnail_url ? materialsBase + lesson.thumbnail_url : null,
        has_video: !!lesson.video_url,
        text_content: unlocked ? lesson.text_content : '',
        quizzes: quizzesByLesson[lesson.id] || [],
        stats: statsByLesson[lesson.id] || null,
      };
    });

    const totalLessons = lessons.length;
    const completedLessons = completedLessonIds.size;

    res.json({
      success: true,
      data: {
        course: {
          ...course,
          teacher: teacher && !isStaff(req.user) ? { ...teacher, email: undefined } : teacher,
          has_access: courseAccess,
          student_count: studentCount || 0,
          students: studentPreview,
          lessons_count: lessonsWithAccess.length,
          lessons: lessonsWithAccess,
          progress: req.user?.role === 'student'
            ? {
              completed_lessons: completedLessons,
              total_lessons: totalLessons,
              percentage: totalLessons > 0 ? Math.round((completedLessons / totalLessons) * 100) : 0
            }
            : null
        }
      }
    });
  } catch (error) {
    console.error('Course details error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch course details: ' + error.message
    });
  }
});

/**
 * PUT /api/courses/:id
 * Update course (Teacher only)
 */
router.put('/:id', authenticateToken, hasRole('teacher', 'admin', 'super_admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, category, color, icon, cover_image, code, is_free, is_published, teacher_id } = req.body;

    // Verify ownership — a teacher only touches their own; admin/super_admin
    // can edit any course.
    const { data: course } = await supabase
      .from('courses')
      .select('teacher_id')
      .eq('id', id)
      .single();

    if (!course) {
      return res.status(404).json({
        success: false,
        error: 'Course not found'
      });
    }

    const isOwnerTeacher = req.user.role === 'teacher' && course.teacher_id === req.user.userId;
    const isAdminRole = req.user.role === 'admin' || req.user.role === 'super_admin';
    if (!isOwnerTeacher && !isAdminRole) {
      return res.status(403).json({
        success: false,
        error: 'You can only update your own courses'
      });
    }

    // Only update fields actually present in the request, so a partial
    // update doesn't null out columns the client didn't send.
    const updatePayload = {};
    if (title !== undefined) updatePayload.title = title;
    if (description !== undefined) updatePayload.description = description;
    if (category !== undefined) updatePayload.category = category;
    if (color !== undefined) updatePayload.color = color;
    if (icon !== undefined) updatePayload.icon = icon;
    if (cover_image !== undefined) updatePayload.cover_image = cover_image;
    if (code !== undefined) updatePayload.code = code;
    if (typeof is_free === 'boolean') updatePayload.is_free = is_free;
    if (typeof is_published === 'boolean') updatePayload.is_published = is_published;
    // Reassigning the owning teacher is an admin-only capability.
    if (isAdminRole && teacher_id !== undefined) updatePayload.teacher_id = teacher_id;

    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No fields to update'
      });
    }

    // Update course
    const { data: updatedCourse, error } = await supabase
      .from('courses')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Course updated successfully',
      data: { course: updatedCourse }
    });
  } catch (error) {
    console.error('Course update error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update course: ' + error.message
    });
  }
});

/**
 * DELETE /api/courses/:id
 * Delete course (Teacher only)
 */
router.delete('/:id', authenticateToken, hasRole('teacher', 'admin', 'super_admin'), async (req, res) => {
  try {
    const { id } = req.params;

    // Verify course exists and ownership
    const { data: course } = await supabase
      .from('courses')
      .select('teacher_id')
      .eq('id', id)
      .single();

    if (!course) {
      return res.status(404).json({
        success: false,
        error: 'Course not found'
      });
    }

    const isOwnerTeacher = req.user.role === 'teacher' && course.teacher_id === req.user.userId;
    const isAdminRole = req.user.role === 'admin' || req.user.role === 'super_admin';
    if (!isOwnerTeacher && !isAdminRole) {
      return res.status(403).json({
        success: false,
        error: 'You can only delete your own courses'
      });
    }

    // Quizzes (course-level and lesson-level) -> questions & submissions
    const { data: quizzes } = await supabase
      .from('quizzes')
      .select('id')
      .eq('course_id', id);
    const quizIds = (quizzes || []).map(q => q.id);

    if (quizIds.length > 0) {
      await supabase.from('quiz_questions').delete().in('quiz_id', quizIds);
      await supabase.from('quiz_submissions').delete().in('quiz_id', quizIds);
    }
    await supabase.from('quizzes').delete().eq('course_id', id);

    // Lessons -> completions & uploaded files
    const { data: lessons } = await supabase
      .from('lessons')
      .select('id, file_url')
      .eq('course_id', id);
    const lessonIds = (lessons || []).map(l => l.id);

    if (lessonIds.length > 0) {
      await supabase.from('lesson_completions').delete().in('lesson_id', lessonIds);

      const lessonFileUrls = lessons.filter(l => l.file_url).map(l => l.file_url);
      if (lessonFileUrls.length > 0) {
        await supabase.storage.from('course-materials').remove(lessonFileUrls);
      }
    }
    await supabase.from('lessons').delete().eq('course_id', id);

    // Assignments -> submissions & uploaded files
    const { data: assignments } = await supabase
      .from('assignments')
      .select('id')
      .eq('course_id', id);
    const assignmentIds = (assignments || []).map(a => a.id);

    if (assignmentIds.length > 0) {
      const { data: submissions } = await supabase
        .from('assignment_submissions')
        .select('file_url')
        .in('assignment_id', assignmentIds);

      const submissionFileUrls = (submissions || []).filter(s => s.file_url).map(s => s.file_url);
      if (submissionFileUrls.length > 0) {
        await supabase.storage.from('assignments').remove(submissionFileUrls);
      }

      await supabase.from('assignment_submissions').delete().in('assignment_id', assignmentIds);
    }
    await supabase.from('assignments').delete().eq('course_id', id);

    // Enrollments
    await supabase.from('course_enrollments').delete().eq('course_id', id);

    // Live classes -> participants
    const { data: liveClasses } = await supabase
      .from('live_classes')
      .select('id')
      .eq('course_id', id);
    const liveClassIds = (liveClasses || []).map(lc => lc.id);

    if (liveClassIds.length > 0) {
      await supabase.from('live_class_participants').delete().in('live_class_id', liveClassIds);
    }
    await supabase.from('live_classes').delete().eq('course_id', id);

    // Finally, delete the course itself
    const { error } = await supabase
      .from('courses')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.json({
      success: true,
      message: 'Course and all related content deleted successfully'
    });
  } catch (error) {
    console.error('Course deletion error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete course: ' + error.message
    });
  }
});

/**
 * GET /api/courses/:id/roster
 * Enrolled students + their live-class payment status for this course
 * (student_course_subscriptions — see sql/038). Owning teacher, or
 * admin/super_admin; a teacher can only see their own class's roster.
 */
router.get('/:id/roster', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: course } = await supabase
      .from('courses').select('id, teacher_id').eq('id', id).maybeSingle();
    if (!course) return res.status(404).json({ success: false, error: 'Course not found' });

    const isOwnerTeacher = req.user.role === 'teacher' && course.teacher_id === req.user.userId;
    const isAdminRole = req.user.role === 'admin' || req.user.role === 'super_admin';
    if (!isOwnerTeacher && !isAdminRole) {
      return res.status(403).json({ success: false, error: 'You can only view your own course roster' });
    }

    const [{ data: enrollments }, { data: subs }] = await Promise.all([
      supabase
        .from('course_enrollments')
        .select('enrolled_at, users:student_id (id, name, email, avatar_url)')
        .eq('course_id', id)
        .order('enrolled_at', { ascending: true }),
      supabase
        .from('student_course_subscriptions')
        .select('student_id, expiry_date, last_paid_at')
        .eq('course_id', id)
    ]);

    const subByStudent = Object.fromEntries((subs || []).map(s => [s.student_id, s]));

    const roster = (enrollments || []).filter(e => e.users).map(e => {
      const sub = subByStudent[e.users.id];
      return {
        id: e.users.id,
        name: e.users.name,
        email: e.users.email,
        avatar_url: e.users.avatar_url,
        enrolled_at: e.enrolled_at,
        paid: isSubscriptionActive(sub?.expiry_date),
        expiry_date: sub?.expiry_date || null,
        last_paid_at: sub?.last_paid_at || null
      };
    });

    res.json({ success: true, data: { roster } });
  } catch (error) {
    console.error('Course roster error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch roster: ' + error.message });
  }
});

/**
 * Staff managing who is in a class. Owning teacher, or admin/super_admin.
 * Returns the course row, or sends the error response and returns null.
 */
async function loadManagedCourse(req, res) {
  const { data: course } = await supabase
    .from('courses').select('id, teacher_id').eq('id', req.params.id).maybeSingle();
  if (!course) {
    res.status(404).json({ success: false, error: 'Course not found' });
    return null;
  }
  const isOwnerTeacher = req.user.role === 'teacher' && course.teacher_id === req.user.userId;
  const isAdminRole = req.user.role === 'admin' || req.user.role === 'super_admin';
  if (!isOwnerTeacher && !isAdminRole) {
    res.status(403).json({ success: false, error: 'You can only manage your own class' });
    return null;
  }
  return course;
}

/**
 * Teaching progress — which lessons the teacher has taught in class (see sql/071_class_taught_lessons.sql).
 *   GET    /api/courses/:id/teaching               lessons in order + taught dates, pace %, the next lesson to teach
 *   POST   /api/courses/:id/teaching               { lesson_id, taught_on?, live_class_id? }  mark a lesson taught
 *   DELETE /api/courses/:id/teaching/:lessonId     un-mark it
 * The course's teacher and admins may record it.
 */
async function loadTeaching(courseId) {
  const [{ data: lessons, error: e1 }, { data: taught, error: e2 }] = await Promise.all([
    supabase.from('lessons').select('id, title, order_number, created_at').eq('course_id', courseId),
    supabase.from('class_taught_lessons').select('lesson_id, taught_on, live_class_id').eq('course_id', courseId),
  ]);
  if (e1) throw e1;
  if (e2) throw e2;
  return summarizeTeaching(lessons || [], taught || []);
}

router.get('/:id/teaching', authenticateToken, async (req, res) => {
  try {
    const course = await loadManagedCourse(req, res);
    if (!course) return res;
    res.json({ success: true, data: await loadTeaching(course.id) });
  } catch (error) {
    console.error('Teaching progress error:', error);
    res.status(500).json({ success: false, error: 'Could not load teaching progress' });
  }
});

router.post('/:id/teaching', authenticateToken, async (req, res) => {
  try {
    const course = await loadManagedCourse(req, res);
    if (!course) return res;
    const { lesson_id, taught_on, live_class_id } = req.body || {};
    if (!lesson_id) return res.status(400).json({ success: false, error: 'lesson_id is required' });
    const { data: lesson } = await supabase.from('lessons').select('id').eq('id', lesson_id).eq('course_id', course.id).maybeSingle();
    if (!lesson) return res.status(404).json({ success: false, error: 'That lesson is not in this class' });
    const day = taught_on && /^\d{4}-\d{2}-\d{2}$/.test(taught_on) ? taught_on : new Date().toISOString().slice(0, 10);
    const row = { course_id: course.id, lesson_id, taught_on: day, taught_by: req.user.userId, live_class_id: live_class_id || null };
    const { error } = await supabase.from('class_taught_lessons').upsert(row, { onConflict: 'course_id,lesson_id' });
    if (error) throw error;
    res.json({ success: true, data: await loadTeaching(course.id) });
  } catch (error) {
    console.error('Mark taught error:', error);
    res.status(500).json({ success: false, error: 'Could not save' });
  }
});

router.delete('/:id/teaching/:lessonId', authenticateToken, async (req, res) => {
  try {
    const course = await loadManagedCourse(req, res);
    if (!course) return res;
    const { error } = await supabase.from('class_taught_lessons').delete().eq('course_id', course.id).eq('lesson_id', req.params.lessonId);
    if (error) throw error;
    res.json({ success: true, data: await loadTeaching(course.id) });
  } catch (error) {
    console.error('Unmark taught error:', error);
    res.status(500).json({ success: false, error: 'Could not save' });
  }
});

/**
 * GET /api/courses/:id/student-candidates?q=
 * Active students (matched by name / email / phone) who are not in this class
 * yet — what the "Add students" picker searches.
 */
router.get('/:id/student-candidates', authenticateToken, async (req, res) => {
  try {
    const course = await loadManagedCourse(req, res);
    if (!course) return res;

    const q = String(req.query.q || '').replace(/[^\p{L}\p{N} @._+-]/gu, '').trim();
    if (q.length < 2) return res.json({ success: true, data: { students: [] } });

    const { data: enrolled } = await supabase
      .from('course_enrollments').select('student_id').eq('course_id', course.id);
    const inClass = new Set((enrolled || []).map(e => e.student_id));

    const { data: found, error } = await supabase
      .from('users')
      .select('id, name, email, phone, avatar_url')
      .eq('role', 'student')
      .eq('is_active', true)
      .or(`name.ilike.%${q}%,email.ilike.%${q}%,phone.ilike.%${q}%`)
      .order('name', { ascending: true })
      .limit(40);
    if (error) throw error;

    res.json({
      success: true,
      data: { students: (found || []).filter(u => !inClass.has(u.id)).slice(0, 20) }
    });
  } catch (error) {
    console.error('Student candidates error:', error);
    res.status(500).json({ success: false, error: 'Failed to search students: ' + error.message });
  }
});

/**
 * POST /api/courses/:id/students   body: { student_ids: [uuid, ...] }
 * Add students to the class (they then get its live-class notifications).
 * Students already in it are skipped.
 */
router.post('/:id/students', authenticateToken, async (req, res) => {
  try {
    const course = await loadManagedCourse(req, res);
    if (!course) return res;

    const wanted = [...new Set([].concat(req.body.student_ids || req.body.student_id || []).filter(Boolean))];
    if (wanted.length === 0) {
      return res.status(400).json({ success: false, error: '`student_ids` is required' });
    }
    if (wanted.length > 200) {
      return res.status(400).json({ success: false, error: 'Add at most 200 students at a time' });
    }

    const [{ data: students }, { data: existing }] = await Promise.all([
      supabase.from('users').select('id').eq('role', 'student').in('id', wanted),
      supabase.from('course_enrollments').select('student_id').eq('course_id', course.id).in('student_id', wanted)
    ]);
    const already = new Set((existing || []).map(e => e.student_id));
    const toAdd = (students || []).map(u => u.id).filter(id => !already.has(id));

    if (toAdd.length) {
      const now = new Date();
      const { error } = await supabase.from('course_enrollments').insert(
        toAdd.map(student_id => ({ id: uuidv4(), course_id: course.id, student_id, enrolled_at: now }))
      );
      if (error) throw error;
    }

    res.status(201).json({
      success: true,
      message: `${toAdd.length} student${toAdd.length === 1 ? '' : 's'} added`,
      data: { added: toAdd.length, already_in_class: already.size }
    });
  } catch (error) {
    console.error('Add students error:', error);
    res.status(500).json({ success: false, error: 'Failed to add students: ' + error.message });
  }
});

/**
 * DELETE /api/courses/:id/students/:studentId
 * Take a student out of the class. Their progress is kept; they stop getting
 * its live-class notifications.
 */
router.delete('/:id/students/:studentId', authenticateToken, async (req, res) => {
  try {
    const course = await loadManagedCourse(req, res);
    if (!course) return res;

    const { error } = await supabase
      .from('course_enrollments')
      .delete()
      .eq('course_id', course.id)
      .eq('student_id', req.params.studentId);
    if (error) throw error;

    res.json({ success: true, message: 'Student removed from the class' });
  } catch (error) {
    console.error('Remove student error:', error);
    res.status(500).json({ success: false, error: 'Failed to remove student: ' + error.message });
  }
});

/**
 * GET /api/courses/:id/enroll
 * Enroll student in course
 */
router.post('/:id/enroll', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if course exists
    const { data: course, error: courseError } = await supabase
      .from('courses')
      .select('id')
      .eq('id', id)
      .single();

    if (courseError || !course) {
      return res.status(404).json({
        success: false,
        error: 'Course not found'
      });
    }

    // Check if already enrolled
    const { data: existing } = await supabase
      .from('course_enrollments')
      .select('id')
      .eq('course_id', id)
      .eq('student_id', req.user.userId)
      .single();

    if (existing) {
      return res.status(400).json({
        success: false,
        error: 'Already enrolled in this course'
      });
    }

    // Enroll student
    const { data: enrollment, error } = await supabase
      .from('course_enrollments')
      .insert({
        id: uuidv4(),
        course_id: id,
        student_id: req.user.userId,
        enrolled_at: new Date()
      })
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({
      success: true,
      message: 'Enrolled in course successfully',
      data: { enrollment }
    });
  } catch (error) {
    console.error('Enrollment error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to enroll: ' + error.message
    });
  }
});

// ── Learning path — OUTER, course-level (drawer body: "pick a lesson") ───
// One node per LESSON, in order, with its own "surprise box" chest right
// after it — claiming a chest is what unlocks the next lesson. This is the
// list a student picks a lesson from; tapping one opens its own granular
// step-by-step path: GET /api/lessons/:id/path (units, their quizzes, then
// the same chest again for confirmation).

/**
 * GET /api/courses/:id/path
 */
router.get('/:id/path', optionalAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const isGuest = !req.user;
    const studentId = req.user?.userId || null;

    const { data: course, error: courseError } = await supabase
      .from('courses')
      .select('*')
      .eq('id', id)
      .single();
    if (courseError || !course) {
      return res.status(404).json({ success: false, error: 'Course not found' });
    }

    let courseAccess = false;
    if (!isGuest) {
      await ensureEnrolled({ supabase, course, user: req.user });
      courseAccess = await hasCourseAccess({ supabase, course, user: req.user });
    }

    const { data: lessons, error: lErr } = await supabase
      .from('lessons')
      .select('id, title, is_free, order_number, thumbnail_url')
      .eq('course_id', id)
      .order('order_number', { ascending: true })
      .order('created_at', { ascending: true });
    if (lErr) throw lErr;

    if (!lessons || lessons.length === 0) {
      return res.json({ success: true, data: { course: { id: course.id, title: course.title }, progress: null, nodes: [] } });
    }

    const lessonIds = lessons.map(l => l.id);

    const [{ data: completions }, { data: quizzes }, { data: claims }] = await Promise.all([
      studentId
        ? supabase.from('lesson_completions').select('lesson_id').eq('student_id', studentId).in('lesson_id', lessonIds)
        : Promise.resolve({ data: [] }),
      // Published quizzes tied to any of these lessons — a unit quiz still
      // carries its parent lesson_id, so this naturally includes both.
      supabase.from('quizzes').select('id, lesson_id').eq('course_id', id).eq('status', 'published').in('lesson_id', lessonIds),
      studentId
        ? supabase.from('path_chest_claims').select('chest_index').eq('student_id', studentId).eq('course_id', id)
        : Promise.resolve({ data: [] })
    ]);

    const completedSet = new Set((completions || []).map(c => c.lesson_id));
    const claimedSet = new Set((claims || []).map(c => c.chest_index));

    const quizIds = (quizzes || []).map(q => q.id);
    const quizIdsByLesson = new Map();
    (quizzes || []).forEach(q => {
      if (!quizIdsByLesson.has(q.lesson_id)) quizIdsByLesson.set(q.lesson_id, []);
      quizIdsByLesson.get(q.lesson_id).push(q.id);
    });

    const bestScoreByQuiz = new Map();
    if (quizIds.length > 0 && studentId) {
      const { data: submissions } = await supabase
        .from('quiz_submissions').select('quiz_id, score')
        .eq('student_id', studentId).in('quiz_id', quizIds);
      (submissions || []).forEach(s => {
        const prev = bestScoreByQuiz.get(s.quiz_id);
        if (prev == null || s.score > prev) bestScoreByQuiz.set(s.quiz_id, s.score);
      });
    }

    let previousDone = true; // lesson 1 is always reachable (subject to access)
    let currentAssigned = false;
    let starsEarned = 0, starsPossible = 0;

    const nodes = [];
    lessons.forEach((lesson, idx) => {
      const lessonAccess = isGuest || courseAccess || lesson.is_free;
      const positioned = OPEN_PROGRESSION || idx === 0 || previousDone;
      const locked = !lessonAccess || !positioned;

      const completed = completedSet.has(lesson.id);
      const quizIdsHere = quizIdsByLesson.get(lesson.id) || [];
      const scores = quizIdsHere.map(qid => bestScoreByQuiz.get(qid)).filter(s => s != null);
      const quizAvg = scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;

      let status = 'locked';
      let stars = 0;
      if (!locked) {
        if (completed) status = 'completed';
        else if (!currentAssigned) { status = 'current'; currentAssigned = true; }
        else status = 'available';
        if (completed) stars = quizAvg == null ? 3 : (starsForScore(quizAvg) ?? 1);
      }
      starsPossible += 3;
      starsEarned += stars;

      // A guest can only ever open lesson 1 (they can't complete it to unlock
      // the next); mark everything else, and every chest, guest-walled.
      const guestWalled = isGuest && (idx > 0);
      nodes.push({
        type: 'lesson',
        id: lesson.id,
        order_number: lesson.order_number ?? idx + 1,
        title: lesson.title,
        thumbnail_url: lesson.thumbnail_url || null,
        status: guestWalled ? 'locked' : status,
        ...(guestWalled ? { lock_reason: 'guest_wall' } : {}),
        stars,        // 0-3
        has_quiz: quizIdsHere.length > 0,
        quiz_best_avg: quizAvg
      });

      nodes.push({
        type: 'chest',
        chest_index: idx,
        lesson_id: lesson.id,
        status: claimedSet.has(idx) ? 'claimed' : (!isGuest && completed) ? 'unlocked' : 'locked',
        ...(isGuest ? { lock_reason: 'guest_wall' } : {}),
        xp_reward: XP_VALUES.PATH_CHEST
      });

      previousDone = completed;
    });

    const completedLessons = lessons.filter(l => completedSet.has(l.id)).length;

    res.json({
      success: true,
      data: {
        course: { id: course.id, title: course.title, is_free: course.is_free, has_access: courseAccess },
        guest: isGuest ? { free_steps: GUEST_FREE_STEPS } : undefined,
        progress: {
          completed_lessons: completedLessons,
          total_lessons: lessons.length,
          percentage: Math.round((completedLessons / lessons.length) * 100),
          stars_earned: starsEarned,
          stars_possible: starsPossible
        },
        nodes
      }
    });
  } catch (error) {
    console.error('Course path error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch course path: ' + error.message });
  }
});

/**
 * POST /api/courses/:id/path/chest/:chestIndex/claim
 * Claim a chest's XP reward. chest_index === that chapter's position in the
 * course. A chapter is "done" iff it has a lesson_completions row — which is
 * either the manual chapter mark-complete (legacy, no units) or the
 * auto-complete in utils/progress.js (every unit + unit quiz done) — so this
 * check is a single source of truth either way.
 */
router.post('/:id/path/chest/:chestIndex/claim', authenticateToken, isStudent, async (req, res) => {
  try {
    const { id } = req.params;
    const chestIndex = parseInt(req.params.chestIndex, 10);
    if (!Number.isFinite(chestIndex) || chestIndex < 0) {
      return res.status(400).json({ success: false, error: 'Invalid chest index' });
    }
    const studentId = req.user.userId;

    const { data: existingClaim } = await supabase
      .from('path_chest_claims')
      .select('chest_index')
      .eq('student_id', studentId)
      .eq('course_id', id)
      .eq('chest_index', chestIndex)
      .maybeSingle();
    if (existingClaim) {
      return res.status(409).json({ success: false, error: 'This chest has already been claimed' });
    }

    const { data: chapters } = await supabase
      .from('lessons')
      .select('id')
      .eq('course_id', id)
      .order('order_number', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(chestIndex + 1);

    if (!chapters || chapters.length <= chestIndex) {
      return res.status(400).json({ success: false, error: 'This chest is not reachable yet' });
    }

    const chapter = chapters[chestIndex];
    const { data: completion } = await supabase
      .from('lesson_completions')
      .select('id')
      .eq('student_id', studentId)
      .eq('lesson_id', chapter.id)
      .maybeSingle();

    if (!completion) {
      return res.status(403).json({ success: false, error: 'Finish this chapter first' });
    }

    const { error: claimError } = await supabase
      .from('path_chest_claims')
      .insert({ student_id: studentId, course_id: id, chest_index: chestIndex });
    if (claimError) throw claimError;

    await awardXp(studentId, XP_VALUES.PATH_CHEST, 'path_chest', id);

    res.status(201).json({
      success: true,
      message: `Chest opened! +${XP_VALUES.PATH_CHEST} XP`,
      data: { xp_awarded: XP_VALUES.PATH_CHEST }
    });
  } catch (error) {
    console.error('Chest claim error:', error);
    res.status(500).json({ success: false, error: 'Failed to claim chest: ' + error.message });
  }
});

module.exports = router;