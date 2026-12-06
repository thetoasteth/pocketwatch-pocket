export function getFieldKey(el) {
  return el?.name || el?.id || "";
}

export function isEditableControl(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function createFormDraftStore() {
  const drafts = Object.create(null);

  function recordField(el) {
    const form = el?.closest?.("form[id]");
    if (!form) return;
    const key = getFieldKey(el);
    if (!key) return;

    const isCheck = el.type === "checkbox" || el.type === "radio";
    const current = isCheck ? Boolean(el.checked) : String(el.value ?? "");
    const baseline = isCheck ? Boolean(el.defaultChecked) : String(el.defaultValue ?? "");

    if (current === baseline) {
      if (drafts[form.id]) {
        delete drafts[form.id][key];
        if (Object.keys(drafts[form.id]).length === 0) {
          delete drafts[form.id];
        }
      }
    } else {
      if (!drafts[form.id]) drafts[form.id] = Object.create(null);
      drafts[form.id][key] = current;
    }
  }

  function clearForm(formId) {
    delete drafts[formId];
  }

  function hasDraft(formId) {
    return Boolean(drafts[formId] && Object.keys(drafts[formId]).length > 0);
  }

  function hasFieldDraft(formId, fieldKey) {
    return Boolean(drafts[formId] && Object.prototype.hasOwnProperty.call(drafts[formId], fieldKey));
  }

  function restoreWithin(root) {
    if (!root?.querySelectorAll) return;
    for (const form of root.querySelectorAll("form[id]")) {
      const formDraft = drafts[form.id];
      if (!formDraft) continue;
      for (const el of form.querySelectorAll("input, textarea, select")) {
        const key = getFieldKey(el);
        if (!key || !Object.prototype.hasOwnProperty.call(formDraft, key)) continue;
        if (el.type === "checkbox" || el.type === "radio") {
          el.checked = Boolean(formDraft[key]);
        } else {
          el.value = String(formDraft[key]);
        }
      }
    }
  }

  function isFormFocused(form, activeElement) {
    return Boolean(
      form &&
        activeElement &&
        form.contains(activeElement) &&
        isEditableControl(activeElement),
    );
  }

  function syncFormValues(form, values, { activeElement = null, skipKeys = [] } = {}) {
    if (!form || !values) return false;
    if (isFormFocused(form, activeElement) || hasDraft(form.id)) {
      return false;
    }
    const skip = new Set(skipKeys);
    for (const el of form.querySelectorAll("input, textarea, select")) {
      const key = getFieldKey(el);
      if (!key || skip.has(key) || !Object.prototype.hasOwnProperty.call(values, key)) continue;
      if (el.type === "checkbox" || el.type === "radio") {
        const nextChecked = Boolean(values[key]);
        el.defaultChecked = nextChecked;
        el.checked = nextChecked;
      } else {
        const nextVal = String(values[key] ?? "");
        el.defaultValue = nextVal;
        el.value = nextVal;
      }
    }
    return true;
  }

  return {
    recordField,
    clearForm,
    hasDraft,
    hasFieldDraft,
    restoreWithin,
    isFormFocused,
    syncFormValues,
  };
}
