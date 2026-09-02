(function () {
  "use strict";

  // The one thing an embed script can always know about itself: the
  // URL it was loaded from. Parsing the API's origin out of that is
  // what lets a customer paste one line and have everything else
  // (config fetch, submission target) resolve automatically — no
  // second config step, no build-time origin baked into the file.
  var scriptEl = document.currentScript;
  var scriptUrl = new URL(scriptEl.src);
  var apiOrigin = scriptUrl.origin;
  var widgetId = scriptUrl.searchParams.get("id");

  if (!widgetId) {
    console.error("[lead-capture widget] missing ?id= on the script tag — nothing to render.");
    return;
  }

  function fieldInputHtml(field) {
    var tag = field.type === "textarea" ? "textarea" : "input";
    var typeAttr = field.type === "textarea" ? "" : ' type="' + field.type + '"';
    var requiredAttr = field.required ? " required" : "";
    return (
      '<label style="display:block;margin-bottom:8px;font:14px sans-serif;">' +
      field.label +
      '<' + tag + typeAttr + ' name="' + field.name + '"' + requiredAttr +
      ' style="display:block;width:100%;box-sizing:border-box;padding:6px;margin-top:2px;font:14px sans-serif;"></' + tag + '>' +
      "</label>"
    );
  }

  function renderWidget(config) {
    var container = document.createElement("div");
    container.style.cssText = "max-width:340px;border:1px solid #ddd;border-radius:8px;padding:16px;font-family:sans-serif;";

    var fieldsHtml = config.fields.map(fieldInputHtml).join("");

    // The honeypot: a real field name, visually hidden (not
    // type="hidden" — some unsophisticated bots skip those; an
    // off-screen text input catches more) so a human never sees or
    // fills it, but a bot filling every field blindly does.
    var honeypotHtml =
      '<input type="text" name="_hp" tabindex="-1" autocomplete="off" ' +
      'style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0;">';

    container.innerHTML =
      "<h3 style='margin:0 0 4px;font-size:16px;'>" + config.title + "</h3>" +
      (config.description ? "<p style='margin:0 0 12px;font-size:13px;color:#555;'>" + config.description + "</p>" : "") +
      "<form>" + fieldsHtml + honeypotHtml +
      "<button type='submit' style='width:100%;padding:8px;font:14px sans-serif;cursor:pointer;'>" + config.buttonText + "</button>" +
      "<p class='lc-status' style='margin:8px 0 0;font-size:12px;'></p>" +
      "</form>";

    var form = container.querySelector("form");
    var status = container.querySelector(".lc-status");

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var formData = new FormData(form);
      var data = {};
      var hp = "";
      formData.forEach(function (value, key) {
        if (key === "_hp") hp = value;
        else data[key] = value;
      });

      status.textContent = "Sending…";

      fetch(apiOrigin + "/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ widgetId: widgetId, data: data, _hp: hp }),
      })
        .then(function (res) {
          if (!res.ok) return res.json().then(function (body) { throw new Error(body.message || "Submission failed"); });
          return res.json();
        })
        .then(function () {
          status.textContent = "Thanks!";
          form.reset();
        })
        .catch(function (err) {
          status.textContent = "Something went wrong. Please try again.";
          console.error("[lead-capture widget]", err);
        });
    });

    scriptEl.insertAdjacentElement("afterend", container);
  }

  fetch(apiOrigin + "/widgets/" + widgetId + "/config")
    .then(function (res) {
      if (!res.ok) throw new Error("Could not load widget config (HTTP " + res.status + ")");
      return res.json();
    })
    .then(renderWidget)
    .catch(function (err) {
      console.error("[lead-capture widget]", err);
    });
})();
