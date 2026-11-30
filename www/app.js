(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const MAX_FILE_SIZE = 10 * 1024 * 1024;
  const ALLOWED_CLASSES = ["SSS1", "SSS2", "SSS3"];

  let supabase = null;
  let currentUser = null;
  let currentProfile = null;
  let assignmentsCache = [];
  let submissionsCache = [];
  let authMode = "login";
  let toastTimer = null;

  const toast = (message, isError = false) => {
    const el = $("#toast");
    el.textContent = message;
    el.className = `toast show${isError ? " error" : ""}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3800);
  };

  const escapeHtml = (value = "") =>
    String(value).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    }[c]));

  const formatDate = (value) =>
    value
      ? new Date(value + (String(value).length === 10 ? "T00:00:00" : "")).toLocaleDateString()
      : "No due date";

  const isTeacher = () => currentProfile?.role === "teacher";

  const configReady = () => {
    const c = window.APP_CONFIG || {};
    return (
      c.SUPABASE_URL?.startsWith("https://") &&
      !c.SUPABASE_URL.includes("YOUR_") &&
      c.SUPABASE_ANON_KEY &&
      !c.SUPABASE_ANON_KEY.includes("YOUR_") &&
      Boolean(c.STORAGE_BUCKET)
    );
  };

  const setBusy = (button, busy, label) => {
    if (!button) return;
    if (busy) {
      button.dataset.oldText = button.innerHTML;
      button.disabled = true;
      button.textContent = label || "Please wait…";
    } else {
      button.disabled = false;
      if (button.dataset.oldText) button.innerHTML = button.dataset.oldText;
    }
  };

  const showAuth = () => {
    $("#auth-screen").classList.remove("hidden");
    $("#app-screen").classList.add("hidden");
  };

  const showApp = () => {
    $("#auth-screen").classList.add("hidden");
    $("#app-screen").classList.remove("hidden");
  };

  const setAuthMode = (mode) => {
    authMode = mode;
    $$(".auth-tab").forEach((b) => b.classList.toggle("active", b.dataset.authMode === mode));
    $("#signup-fields").classList.toggle("hidden", mode !== "signup");
    $("#forgot-password").classList.toggle("hidden", mode !== "login");
    $("#full-name").required = mode === "signup";
    $("#user-class").required = mode === "signup";
    $("#auth-title").textContent = mode === "signup" ? "Create your account" : "Sign in to your account";
    $("#auth-subtitle").textContent =
      mode === "signup" ? "Join your classroom in a few steps." : "Continue your learning journey.";
    $("#auth-submit").innerHTML =
      mode === "signup" ? "Create account <span>→</span>" : "Sign in <span>→</span>";
    $("#password").autocomplete = mode === "signup" ? "new-password" : "current-password";
  };

  const profileFor = async (user) => {
    const { data, error } = await supabase
      .from("profiles")
      .select("id, full_name, class_name, role")
      .eq("id", user.id)
      .single();

    if (error) {
      throw new Error("Could not load your profile. Run supabase/schema.sql first. " + error.message);
    }

    // Backfill profile if an account was created without metadata or before trigger setup
    const metaName = (user.user_metadata?.full_name || "").trim();
    const metaClass = user.user_metadata?.class_name;
    const updates = {};
    if (!data.full_name && metaName) updates.full_name = metaName;
    if (data.role === "student" && !data.class_name && ALLOWED_CLASSES.includes(metaClass)) {
      updates.class_name = metaClass;
    }

    if (Object.keys(updates).length > 0) {
      const { data: updated } = await supabase
        .from("profiles")
        .update(updates)
        .eq("id", user.id)
        .select("id, full_name, class_name, role")
        .single();
      if (updated) return updated;
    }

    return data;
  };

  const bootUser = async (user) => {
    currentUser = user;
    currentProfile = await profileFor(user);

    $("#user-name").textContent = currentProfile.full_name || user.email;
    $("#user-email").textContent = user.email || "";
    $("#avatar").textContent = (currentProfile.full_name || user.email || "U")
      .trim()
      .charAt(0)
      .toUpperCase();
    $("#role-chip").textContent = isTeacher()
      ? "TEACHER"
      : `STUDENT${currentProfile.class_name ? " · " + currentProfile.class_name : ""}`;
    $("#welcome-title").textContent = `Welcome back, ${(currentProfile.full_name || "there").split(" ")[0]}!`;
    $("#welcome-copy").textContent = isTeacher()
      ? "Your classroom is ready. Create tasks and support your students."
      : currentProfile.class_name
        ? `Showing tasks and progress for ${currentProfile.class_name}.`
        : "Your account has no class assigned yet. Contact your teacher.";

    $$(".teacher-only").forEach((el) => el.classList.toggle("hidden", !isTeacher()));
    $("#submission-stat-label").textContent = isTeacher() ? "Submissions received" : "My submissions";
    $("#result-stat-label").textContent = isTeacher() ? "Graded submissions" : "Graded results";
    $("#results-nav-label").textContent = isTeacher() ? "Graded work" : "My results";
    $("#results-heading").textContent = isTeacher() ? "Graded work" : "My results";
    $("#results-subtitle").textContent = isTeacher()
      ? "Review all graded student submissions."
      : "See your grades and teacher feedback.";
    $("#submissions-description").textContent = isTeacher()
      ? "Review student work and provide grades."
      : "Track the work you have submitted.";

    showApp();
    await refreshAll();
  };

  const refreshAll = async () => {
    await Promise.all([loadAssignments(), loadSubmissions(), loadResults()]);
    $("#stat-assignments").textContent = assignmentsCache.length;
    $("#stat-submissions").textContent = submissionsCache.length;
    $("#stat-results").textContent = submissionsCache.filter((s) => s.score !== null).length;
  };

  const empty = (message, detail = "") =>
    `<div class="empty-state"><strong>${escapeHtml(message)}</strong>${escapeHtml(detail)}</div>`;

  const assignmentCard = (a) => {
    const due = a.due_date ? `Due ${formatDate(a.due_date)}` : "No due date";
    const teacherName = a.profiles?.full_name || "Teacher";
    const canDelete = isTeacher() && a.teacher_id === currentUser.id;
    const alreadySubmitted = !isTeacher() && submissionsCache.some((s) => s.assignment_id === a.id);

    const action = isTeacher()
      ? (canDelete ? `<button class="small-btn" data-delete-assignment="${a.id}">Delete</button>` : "")
      : `<button class="small-btn primary" data-submit-assignment="${a.id}" data-title="${escapeHtml(a.title)}" ${alreadySubmitted ? "disabled" : ""}>${alreadySubmitted ? "Submitted" : "Submit work"}</button>`;

    const resource = a.file_path
      ? `<button class="small-btn" data-open-resource="${a.id}">View resource</button>`
      : "";

    return `<article class="assignment-card"><div class="assignment-top"><span class="subject-tag">${escapeHtml(a.subject)}</span><span class="class-tag">${escapeHtml(a.class_name)}</span></div><h3>${escapeHtml(a.title)}</h3><p>${escapeHtml(a.description).slice(0, 220)}${a.description?.length > 220 ? "…" : ""}</p><div class="assignment-meta"><span>◷ ${due}</span><span>By ${escapeHtml(teacherName)}</span></div><div class="card-actions">${action}${resource}</div></article>`;
  };

  const renderAssignments = () => {
    if (!isTeacher() && !currentProfile?.class_name) {
      const msg = empty("No class assigned", "Your student profile has no class selected yet.");
      $("#assignments-list").innerHTML = msg;
      $("#overview-assignments").innerHTML = msg;
      return;
    }

    const html = assignmentsCache.length
      ? assignmentsCache.map(assignmentCard).join("")
      : empty("No assignments yet", "New assignments will appear here.");
    $("#assignments-list").innerHTML = html;
    $("#overview-assignments").innerHTML = assignmentsCache.length
      ? assignmentsCache.slice(0, 4).map(assignmentCard).join("")
      : empty("No assignments yet", "Your classroom is ready for its first task.");
  };

  async function loadAssignments() {
    if (!isTeacher() && !currentProfile?.class_name) {
      assignmentsCache = [];
      renderAssignments();
      return;
    }

    let query = supabase
      .from("assignments")
      .select("id,title,subject,class_name,description,due_date,file_path,created_at,teacher_id,profiles!assignments_teacher_id_fkey(full_name)")
      .order("created_at", { ascending: false });

    if (!isTeacher()) {
      query = query.eq("class_name", currentProfile.class_name);
    }

    const { data, error } = await query;
    if (error) {
      toast("Could not load assignments: " + error.message, true);
      return;
    }

    assignmentsCache = data || [];
    renderAssignments();
  }

  async function loadSubmissions() {
    let query = supabase
      .from("submissions")
      .select("id,assignment_id,student_id,file_path,note,score,remark,submitted_at,profiles!submissions_student_id_fkey(full_name,class_name),assignments!submissions_assignment_id_fkey(title,subject,class_name)")
      .order("submitted_at", { ascending: false });

    if (!isTeacher()) {
      query = query.eq("student_id", currentUser.id);
    }

    const { data, error } = await query;
    if (error) {
      toast("Could not load submissions: " + error.message, true);
      return;
    }

    submissionsCache = data || [];
    renderAssignments();

    $("#submissions-list").innerHTML = submissionsCache.length
      ? submissionsCache
          .map((s) => {
            const student = s.profiles?.full_name || "Student";
            const studentClass = s.profiles?.class_name ? ` (${s.profiles.class_name})` : "";
            const title = s.assignments?.title || "Assignment";
            const grade = s.score === null ? "Awaiting grade" : `${s.score}/100`;
            return `<article class="list-card"><div class="list-main"><h3>${escapeHtml(title)}</h3><p>${isTeacher() ? escapeHtml(student + studentClass) + " · " : ""}${escapeHtml(s.assignments?.subject || "")} · Submitted ${formatDate(s.submitted_at)}</p><p>${escapeHtml(s.note || "No note added")}</p><div class="card-actions"><button class="small-btn" data-open-submission="${s.id}">Open submitted file</button>${isTeacher() ? `<button class="small-btn primary" data-grade="${s.id}">Grade work</button>` : ""}</div></div><span class="grade-pill">${grade}</span></article>`;
          })
          .join("")
      : empty("No submissions yet", "Submitted work will be listed here.");
  }

  async function loadResults() {
    let query = supabase
      .from("submissions")
      .select("id,score,remark,submitted_at,profiles!submissions_student_id_fkey(full_name,class_name),assignments!submissions_assignment_id_fkey(title,subject)")
      .not("score", "is", null)
      .order("submitted_at", { ascending: false });

    if (!isTeacher()) {
      query = query.eq("student_id", currentUser.id);
    }

    const { data, error } = await query;
    if (error) {
      toast("Could not load results: " + error.message, true);
      return;
    }

    $("#results-list").innerHTML = data?.length
      ? data
          .map((r) => {
            const student = r.profiles?.full_name || "Student";
            const studentClass = r.profiles?.class_name ? ` (${r.profiles.class_name})` : "";
            return `<article class="list-card"><div class="list-main"><h3>${escapeHtml(r.assignments?.title || "Assignment")}</h3><p>${isTeacher() ? escapeHtml(student + studentClass) + " · " : ""}${escapeHtml(r.assignments?.subject || "")} · ${formatDate(r.submitted_at)}</p><p>${escapeHtml(r.remark || "No remark provided.")}</p></div><span class="grade-pill">${r.score}/100</span></article>`;
          })
          .join("")
      : empty("No graded results yet", "Your grades and teacher feedback will appear here.");
  }

  const switchView = (name) => {
    if (name === "manage" && !isTeacher()) {
      name = "overview";
    }
    $$(".view").forEach((v) => v.classList.add("hidden"));
    const view = $("#view-" + name);
    if (view) view.classList.remove("hidden");
    $$(".nav-item[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
    $("#page-name").textContent =
      {
        overview: "Overview",
        assignments: "Assignments",
        manage: "Create assignment",
        submissions: "Submissions",
        results: isTeacher() ? "Graded work" : "My results"
      }[name] || "Overview";
    $("#sidebar").classList.remove("open");
    if (name === "overview") refreshAll();
    if (name === "assignments") loadAssignments();
    if (name === "submissions") loadSubmissions();
    if (name === "results") loadResults();
  };

  const validateFile = (file) => {
    if (!file) return "Choose a file first.";
    if (file.size > MAX_FILE_SIZE) return "File is too large. Maximum size is 10 MB.";
    if (!["application/pdf", "image/jpeg", "image/png"].includes(file.type)) {
      return "Only PDF, JPG and PNG files are allowed.";
    }
    return null;
  };

  const safeFileName = (name) =>
    name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-90);

  const uploadFile = async (file, folder) => {
    const path = `${folder}/${currentUser.id}/${Date.now()}-${safeFileName(file.name)}`;
    const { data, error } = await supabase.storage
      .from(window.APP_CONFIG.STORAGE_BUCKET)
      .upload(path, file, { upsert: false, contentType: file.type });
    if (error) throw error;
    return data.path;
  };

  const openPrivateFile = async (path) => {
    const { data, error } = await supabase.storage
      .from(window.APP_CONFIG.STORAGE_BUCKET)
      .createSignedUrl(path, 300);
    if (error) throw error;
    window.open(data.signedUrl, "_blank", "noopener");
  };

  // Authentication
  $$(".auth-tab").forEach((b) => b.addEventListener("click", () => setAuthMode(b.dataset.authMode)));

  $("#auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!configReady()) {
      toast("Add your Supabase URL and publishable/anon key in js/config.js first.", true);
      return;
    }

    const button = $("#auth-submit");
    setBusy(button, true, "Please wait…");
    const email = $("#email").value.trim().toLowerCase();
    const password = $("#password").value;

    try {
      if (authMode === "signup") {
        const fullName = $("#full-name").value.trim();
        const className = $("#user-class").value;
        if (!fullName || !ALLOWED_CLASSES.includes(className)) {
          throw new Error("Enter your full name and select your class.");
        }

        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { full_name: fullName, class_name: className } }
        });
        if (error) throw error;

        if (data.session) {
          await bootUser(data.user);
        } else {
          toast("Account created. Check your email to confirm, then sign in.");
          setAuthMode("login");
        }
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        await bootUser(data.user);
      }
    } catch (e) {
      toast(e.message || "Authentication failed.", true);
    } finally {
      setBusy(button, false);
    }
  });

  $("#forgot-password").addEventListener("click", async () => {
    if (!configReady()) return toast("Configure Supabase first.", true);
    const email = $("#email").value.trim();
    if (!email) return toast("Enter your email address first.", true);
    const { error } = await supabase.auth.resetPasswordForEmail(email);
    toast(error ? error.message : "Password reset instructions sent if the account exists.", !!error);
  });

  $("#toggle-password").addEventListener("click", () => {
    const p = $("#password");
    const reveal = p.type === "password";
    p.type = reveal ? "text" : "password";
    $("#toggle-password").textContent = reveal ? "Hide" : "Show";
  });

  $("#logout-button").addEventListener("click", async () => {
    const { error } = await supabase.auth.signOut();
    if (error) toast(error.message, true);
    currentUser = null;
    currentProfile = null;
    assignmentsCache = [];
    submissionsCache = [];
    showAuth();
  });

  supabase =
    configReady() && window.supabase
      ? window.supabase.createClient(
          window.APP_CONFIG.SUPABASE_URL,
          window.APP_CONFIG.SUPABASE_ANON_KEY,
          { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }
        )
      : null;

  // Navigation and mobile menu
  $$(".nav-item[data-view]").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
  $$("[data-go]").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.go)));
  $("#menu-button").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
  $("#side-nav").addEventListener("click", (e) => {
    if (e.target.closest("button[data-view]")) $("#sidebar").classList.remove("open");
  });

  // Teacher creates and publishes assignments
  $("#assignment-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!isTeacher()) return toast("Only a teacher can create assignments.", true);

    const btn = e.submitter;
    setBusy(btn, true, "Publishing…");
    let uploadedPath = null;

    try {
      const file = $("#assignment-file").files[0];
      if (file) {
        const problem = validateFile(file);
        if (problem) throw new Error(problem);
        uploadedPath = await uploadFile(file, "resources");
      }

      const row = {
        teacher_id: currentUser.id,
        title: $("#assignment-title").value.trim(),
        subject: $("#assignment-subject").value,
        class_name: $("#assignment-class").value,
        description: $("#assignment-description").value.trim(),
        due_date: $("#assignment-due").value || null,
        file_path: uploadedPath
      };

      const { error } = await supabase.from("assignments").insert(row);
      if (error) throw error;

      e.target.reset();
      toast("Assignment published successfully.");
      await refreshAll();
      switchView("assignments");
    } catch (err) {
      if (uploadedPath) {
        await supabase.storage.from(window.APP_CONFIG.STORAGE_BUCKET).remove([uploadedPath]);
      }
      toast(err.message || "Could not publish assignment.", true);
    } finally {
      setBusy(btn, false);
    }
  });

  // Student submission
  $("#submission-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isTeacher()) return toast("Teacher accounts cannot submit student work.", true);

    const file = $("#submission-file").files[0];
    const problem = validateFile(file);
    if (problem) return toast(problem, true);

    const btn = e.submitter;
    setBusy(btn, true, "Submitting…");
    let uploadedPath = null;

    try {
      const assignmentId = $("#submission-assignment-id").value;
      uploadedPath = await uploadFile(file, "submissions");

      const { error } = await supabase.from("submissions").insert({
        assignment_id: assignmentId,
        student_id: currentUser.id,
        file_path: uploadedPath,
        note: $("#submission-note").value.trim()
      });

      if (error) {
        if (error.code === "23505") {
          throw new Error("You have already submitted work for this assignment.");
        }
        throw error;
      }

      $("#submission-dialog").close();
      e.target.reset();
      toast("Your work has been submitted.");
      await refreshAll();
      switchView("submissions");
    } catch (err) {
      if (uploadedPath) {
        await supabase.storage.from(window.APP_CONFIG.STORAGE_BUCKET).remove([uploadedPath]);
      }
      toast(err.message || "Submission failed.", true);
    } finally {
      setBusy(btn, false);
    }
  });

  // Grade a student's submission
  $("#grade-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!isTeacher()) return toast("Only teachers can grade work.", true);

    const score = Number($("#grade-score").value);
    if (!Number.isInteger(score) || score < 0 || score > 100) {
      return toast("Enter a whole-number score from 0 to 100.", true);
    }

    const btn = e.submitter;
    setBusy(btn, true, "Saving…");
    try {
      const { error } = await supabase
        .from("submissions")
        .update({
          score,
          remark: $("#grade-remark").value.trim(),
          graded_at: new Date().toISOString()
        })
        .eq("id", $("#grade-submission-id").value);

      if (error) throw error;
      $("#grade-dialog").close();
      e.target.reset();
      toast("Grade saved successfully.");
      await refreshAll();
    } catch (err) {
      toast(err.message || "Could not save grade.", true);
    } finally {
      setBusy(btn, false);
    }
  });

  // Delegated card actions
  document.addEventListener("click", async (e) => {
    const submit = e.target.closest("[data-submit-assignment]");
    if (submit) {
      $("#submission-assignment-id").value = submit.dataset.submitAssignment;
      $("#submission-assignment-title").textContent = submit.dataset.title;
      $("#submission-dialog").showModal();
      return;
    }

    const del = e.target.closest("[data-delete-assignment]");
    if (del) {
      if (!confirm("Delete this assignment? Any linked student submissions will also be removed.")) return;
      const target = assignmentsCache.find((x) => x.id === del.dataset.deleteAssignment);
      const { error } = await supabase.from("assignments").delete().eq("id", del.dataset.deleteAssignment);
      if (error) {
        toast(error.message, true);
      } else {
        if (target?.file_path) {
          await supabase.storage.from(window.APP_CONFIG.STORAGE_BUCKET).remove([target.file_path]);
        }
        toast("Assignment deleted.");
        await refreshAll();
      }
      return;
    }

    const resource = e.target.closest("[data-open-resource]");
    if (resource) {
      const a = assignmentsCache.find((x) => x.id === resource.dataset.openResource);
      if (a?.file_path) {
        try {
          await openPrivateFile(a.file_path);
        } catch (err) {
          toast(err.message, true);
        }
      }
      return;
    }

    const openSub = e.target.closest("[data-open-submission]");
    if (openSub) {
      const s = submissionsCache.find((x) => x.id === openSub.dataset.openSubmission);
      if (s) {
        try {
          await openPrivateFile(s.file_path);
        } catch (err) {
          toast(err.message, true);
        }
      }
      return;
    }

    const grade = e.target.closest("[data-grade]");
    if (grade) {
      const s = submissionsCache.find((x) => x.id === grade.dataset.grade);
      $("#grade-submission-id").value = s.id;
      $("#grade-score").value = s.score ?? "";
      $("#grade-remark").value = s.remark ?? "";
      $("#grade-dialog").showModal();
      return;
    }

    if (e.target.closest("[data-close-dialog]")) {
      e.target.closest("dialog").close();
    }
  });

  $("#year").textContent = new Date().getFullYear();

  if (!configReady()) {
    showAuth();
    toast("Setup needed: add your Supabase project URL and publishable/anon key in js/config.js.", true);
  } else if (supabase) {
    supabase.auth.getSession().then(async ({ data, error }) => {
      if (error) {
        toast(error.message, true);
        return;
      }
      if (data.session) {
        try {
          await bootUser(data.session.user);
        } catch (e) {
          toast(e.message, true);
          await supabase.auth.signOut();
        }
      }
    });

    supabase.auth.onAuthStateChange((_event, session) => {
      if (!session) {
        currentUser = null;
        currentProfile = null;
        assignmentsCache = [];
        submissionsCache = [];
        showAuth();
      }
    });
  }
})();
