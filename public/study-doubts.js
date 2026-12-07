/**
 * study-doubts.js — Study tab Doubt Community (feed, detail thread, image upload,
 * likes, author solved toggle, reporting, and admin moderation queue).
 * Extends window.Study (see study.js). Backend: /api/study/doubts/*
 */
(function () {
  var S = window.Study, $ = S.$, esc = S.esc, ACT = S.ACT;
  var DB = S.doubts = {};

  var state = {
    filter: 'all',     // all | open | solved | mine | reports
    q: '',
    items: [],
    hasMore: false,
    isModerator: false,
    openReportCount: 0,
    suspendedUntil: null,
    suspendReason: '',
    imageUploadsEnabled: true,
    myQuota: null,
    activeDoubt: null,
    comments: [],
    composerImage: null, // { mediaToken, previewUrl }
    uploading: false,
  };

  function body() { return $('stBody'); }

  function fmtRel(iso) {
    if (!iso) return '';
    var diff = Math.max(0, Date.now() - new Date(iso).getTime());
    var mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + 'm ago';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    var days = Math.floor(hrs / 24);
    if (days < 30) return days + 'd ago';
    return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  }

  function av(name) {
    return '<span class="st-db-av" style="background:' + S.avatarColor(name) + '">' + S.initial(name) + '</span>';
  }

  function statusBadge(solved) {
    return solved
      ? '<span class="st-db-status is-solved"><i class="ti ti-circle-check"></i>Solved</span>'
      : '<span class="st-db-status is-open"><i class="ti ti-circle-dot"></i>Open</span>';
  }

  // Client-side resize + JPEG compression before sending to server.
  // Server still validates magic bytes and re-encodes via Jimp.
  function prepareImageDataUrl(file) {
    return new Promise(function (resolve, reject) {
      if (!file) return reject(new Error('No file selected'));
      var okTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/bmp', 'image/webp'];
      if (file.type && okTypes.indexOf(file.type.toLowerCase()) === -1) {
        return reject(new Error('Only image files (JPEG, PNG, GIF, BMP) are allowed'));
      }
      if (file.size > 12 * 1024 * 1024) {
        return reject(new Error('Selected file is too large'));
      }
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('Could not read file')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('Invalid image file')); };
        img.onload = function () {
          var w = img.naturalWidth || img.width;
          var h = img.naturalHeight || img.height;
          var maxSide = 1200;
          if (w > maxSide || h > maxSide) {
            var s = Math.min(maxSide / w, maxSide / h);
            w = Math.max(1, Math.round(w * s));
            h = Math.max(1, Math.round(h * s));
          }
          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.84));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function uploadImageFile(file) {
    var dataUrl = await prepareImageDataUrl(file);
    return S.api('/doubts/upload', 'POST', { image: dataUrl });
  }

  function showLightbox(src) {
    if (!src) return;
    var existing = $('stDbLightbox');
    if (existing) existing.remove();
    var el = document.createElement('div');
    el.id = 'stDbLightbox';
    el.className = 'st-db-lightbox';
    el.innerHTML =
      '<button class="st-db-lb-close" aria-label="Close image"><i class="ti ti-x"></i></button>' +
      '<img src="' + esc(src) + '" alt="Doubt attachment">';
    el.addEventListener('click', function () { el.remove(); });
    document.body.appendChild(el);
  }

  // ═════════════════════════ DOUBTS FEED ═════════════════════════
  DB.doubts = async function () {
    body().innerHTML =
      '<div class="st-db-head">' +
        '<div><h2 class="st-db-title">Doubts</h2><p class="st-db-sub">Ask questions and share worked solutions</p></div>' +
        '<button class="st-db-primary" data-act="dbAsk"><i class="ti ti-plus"></i>Ask doubt</button>' +
      '</div>' +
      '<div class="st-db-search"><i class="ti ti-search"></i><input id="dbSearch" maxlength="80" placeholder="Search doubts" value="' + esc(state.q) + '" aria-label="Search doubts"></div>' +
      '<div class="st-db-filters" id="dbFilters"></div>' +
      '<div id="dbFeed"><div class="st-db-empty">Loading doubts</div></div>';

    var searchEl = $('dbSearch');
    var searchTimer = null;
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.q = searchEl.value.trim();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          if (state.filter !== 'reports') loadFeed(false);
        }, 260);
      });
    }

    renderFilterChips();
    if (state.filter === 'reports') await loadReports();
    else await loadFeed(false);
  };

  function renderFilterChips() {
    var box = $('dbFilters');
    if (!box) return;
    var chips = [
      ['all', 'All'],
      ['open', 'Open'],
      ['solved', 'Solved'],
      ['mine', 'Mine'],
    ];
    if (state.isModerator) {
      chips.push(['reports', 'Reports' + (state.openReportCount ? ' (' + state.openReportCount + ')' : '')]);
    }
    box.innerHTML = chips.map(function (c) {
      var cls = 'st-db-chip' + (state.filter === c[0] ? ' on' : '') + (c[0] === 'reports' && state.openReportCount ? ' has-alert' : '');
      return '<button class="' + cls + '" data-act="dbFilter" data-f="' + c[0] + '">' + esc(c[1]) + '</button>';
    }).join('');
  }

  async function loadFeed(append) {
    var feed = $('dbFeed');
    if (!feed) return;
    if (!append) feed.innerHTML = '<div class="st-db-empty">Loading doubts</div>';
    try {
      var qs = '?filter=' + encodeURIComponent(state.filter);
      if (state.q) qs += '&q=' + encodeURIComponent(state.q);
      if (append && state.items.length) {
        qs += '&before=' + encodeURIComponent(state.items[state.items.length - 1].createdAt);
      }
      var d = await S.api('/doubts' + qs);
      state.isModerator = !!d.isModerator;
      state.openReportCount = Number(d.openReportCount || 0);
      state.suspendedUntil = d.suspendedUntil || null;
      state.suspendReason = d.suspendReason || '';
      state.imageUploadsEnabled = d.imageUploadsEnabled !== false;
      state.myQuota = d.myQuota || null;
      state.hasMore = !!d.hasMore;
      state.items = append ? state.items.concat(d.items || []) : (d.items || []);
      renderFilterChips();
      renderFeed();
    } catch (e) {
      if (feed) feed.innerHTML = '<div class="st-db-empty">' + esc(S.err(e)) + '</div>';
    }
  }

  function renderFeed() {
    var feed = $('dbFeed');
    if (!feed) return;
    var html = '';
    if (state.suspendedUntil) {
      var untilStr = new Date(state.suspendedUntil).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      html += '<div class="st-db-notice"><i class="ti ti-alert-circle"></i><span>Posting is suspended until ' + esc(untilStr) + (state.suspendReason ? ' (' + esc(state.suspendReason) + ')' : '') + '</span></div>';
    }
    if (!state.items.length) {
      html += '<div class="st-db-empty">' + (state.q ? 'No matching doubts found' : 'No doubts posted yet. Start by asking one') + '</div>';
      feed.innerHTML = html;
      return;
    }
    html += '<div class="st-db-list">' + state.items.map(renderCard).join('') + '</div>';
    if (state.hasMore) {
      html += '<button class="st-db-more" data-act="dbMore">Load older doubts</button>';
    }
    feed.innerHTML = html;
  }

  function renderCard(d) {
    return (
      '<article class="st-db-card" data-act="dbOpen" data-id="' + esc(d.id) + '">' +
        '<div class="st-db-card-top">' +
          av(d.authorName) +
          '<div class="st-db-meta">' +
            '<span class="st-db-author">' + esc(d.authorName) + (d.mine ? ' (you)' : '') + '</span>' +
            '<span class="st-db-submeta">' + esc(d.subject) + ' · ' + esc(fmtRel(d.createdAt)) + '</span>' +
          '</div>' +
          statusBadge(d.solved) +
        '</div>' +
        '<h3 class="st-db-card-title">' + esc(d.title) + '</h3>' +
        (d.body ? '<p class="st-db-card-body">' + esc(d.body) + '</p>' : '') +
        (d.imageUrl ? '<div class="st-db-thumb"><img src="' + esc(d.imageUrl) + '" alt="Doubt image" loading="lazy"></div>' : '') +
        '<div class="st-db-card-foot">' +
          '<button class="st-db-act ' + (d.liked ? 'liked' : '') + '" data-act="dbLike" data-id="' + esc(d.id) + '" aria-label="Like">' +
            '<i class="ti ' + (d.liked ? 'ti-heart-filled' : 'ti-heart') + '"></i>' +
            '<span class="st-db-num">' + d.likeCount + '</span>' +
          '</button>' +
          '<span class="st-db-stat"><i class="ti ti-message-circle"></i><span class="st-db-num">' + d.commentCount + '</span></span>' +
          '<span class="st-db-spacer"></span>' +
          (!d.mine ? '<button class="st-db-icon-btn" data-act="dbReportOpen" data-type="doubt" data-did="' + esc(d.id) + '" aria-label="Report doubt"><i class="ti ti-flag"></i></button>' : '') +
        '</div>' +
      '</article>'
    );
  }

  ACT.dbFilter = function (el) {
    state.filter = el.getAttribute('data-f') || 'all';
    renderFilterChips();
    if (state.filter === 'reports') loadReports();
    else loadFeed(false);
  };
  ACT.dbMore = function () { loadFeed(true); };
  ACT.dbOpen = function (el, ev) {
    if (ev && ev.target && ev.target.closest('button')) return;
    S.go('doubt', { id: el.getAttribute('data-id') });
  };

  ACT.dbLike = async function (el, ev) {
    if (ev) ev.stopPropagation();
    var id = el.getAttribute('data-id');
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(id) + '/like', 'POST');
      for (var i = 0; i < state.items.length; i++) {
        if (state.items[i].id === id) {
          state.items[i].liked = !!res.liked;
          state.items[i].likeCount = Number(res.likeCount || 0);
        }
      }
      if (state.activeDoubt && state.activeDoubt.id === id) {
        state.activeDoubt.liked = !!res.liked;
        state.activeDoubt.likeCount = Number(res.likeCount || 0);
        renderDetail();
      } else {
        renderFeed();
      }
    } catch (e) { S.say(S.err(e), 'error'); }
  };

  // ═════════════════════════ ASK DOUBT SHEET ═════════════════════════
  var askMedia = null;
  var askUploading = false;

  ACT.dbAsk = function () {
    if (state.suspendedUntil) {
      S.say('Your doubt posting is currently suspended', 'error');
      return;
    }
    askMedia = null;
    askUploading = false;
    var subjList = ((S.me && S.me.subjects) || []).map(function (s) { return s.name; });
    if (subjList.indexOf('General') === -1) subjList.unshift('General');

    S.sheet(
      '<h2 class="st-db-sheet-title">Ask a doubt</h2>' +
      '<div class="st-db-subchips" id="dbSubChips">' +
        subjList.slice(0, 8).map(function (name, idx) {
          return '<button type="button" class="st-db-chip' + (idx === 0 ? ' on' : '') + '" data-act="dbPickSub" data-s="' + esc(name) + '">' + esc(name) + '</button>';
        }).join('') +
      '</div>' +
      '<label class="st-db-field"><span>Subject</span><input id="dbNewSub" maxlength="40" value="General" placeholder="Subject or topic"></label>' +
      '<label class="st-db-field"><span>Question title</span><input id="dbNewTitle" maxlength="140" placeholder="Summarize your doubt in one line"></label>' +
      '<label class="st-db-field"><span>Details</span><textarea id="dbNewBody" maxlength="1500" rows="4" placeholder="Add context, what you tried, or where you got stuck"></textarea></label>' +
      (state.imageUploadsEnabled
        ? '<div class="st-db-upload-row">' +
            '<label class="st-db-upload-btn" for="dbAskFile"><i class="ti ti-photo"></i><span id="dbAskFileLabel">Attach photo</span></label>' +
            '<input id="dbAskFile" type="file" accept="image/jpeg,image/png,image/gif,image/bmp" style="display:none">' +
          '</div>' +
          '<div id="dbAskPreview" class="st-db-preview"></div>'
        : '<div class="st-db-submeta">Photo attachments are not enabled on this server</div>') +
      '<button class="st-db-submit" id="dbPostBtn" data-act="dbPostDoubt">Post doubt</button>'
    );

    var fileInput = $('dbAskFile');
    if (fileInput) {
      fileInput.addEventListener('change', async function () {
        var file = fileInput.files && fileInput.files[0];
        if (!file) return;
        askUploading = true;
        var lbl = $('dbAskFileLabel');
        var btn = $('dbPostBtn');
        if (lbl) lbl.textContent = 'Uploading photo';
        if (btn) btn.disabled = true;
        try {
          var up = await uploadImageFile(file);
          askMedia = up;
          var prev = $('dbAskPreview');
          if (prev) {
            prev.innerHTML =
              '<img src="' + esc(up.previewUrl) + '" alt="Preview">' +
              '<button type="button" class="st-db-prev-rm" data-act="dbClearAskImg" aria-label="Remove image"><i class="ti ti-x"></i></button>';
          }
          if (lbl) lbl.textContent = 'Change photo';
        } catch (err) {
          askMedia = null;
          S.say(S.err(err), 'error');
          if (lbl) lbl.textContent = 'Attach photo';
        } finally {
          askUploading = false;
          if (btn) btn.disabled = false;
          fileInput.value = '';
        }
      });
    }
  };

  ACT.dbPickSub = function (el) {
    var val = el.getAttribute('data-s') || 'General';
    if ($('dbNewSub')) $('dbNewSub').value = val;
    var chips = $('dbSubChips') ? $('dbSubChips').children : [];
    for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('on', chips[i] === el);
  };
  ACT.dbClearAskImg = function () {
    askMedia = null;
    if ($('dbAskPreview')) $('dbAskPreview').innerHTML = '';
    if ($('dbAskFileLabel')) $('dbAskFileLabel').textContent = 'Attach photo';
  };
  ACT.dbPostDoubt = async function () {
    if (askUploading) return S.say('Photo is still uploading', 'info');
    var title = ($('dbNewTitle') && $('dbNewTitle').value || '').trim();
    var bodyText = ($('dbNewBody') && $('dbNewBody').value || '').trim();
    var subject = ($('dbNewSub') && $('dbNewSub').value || '').trim() || 'General';
    if (title.length < 3) return S.say('Enter a title of at least 3 characters', 'error');

    var btn = $('dbPostBtn');
    if (btn) btn.disabled = true;
    try {
      var res = await S.api('/doubts', 'POST', {
        title: title,
        body: bodyText,
        subject: subject,
        mediaToken: askMedia ? askMedia.mediaToken : '',
      });
      S.closeSheet();
      S.say('Doubt posted', 'success');
      state.filter = 'all';
      if (res && res.doubt) S.go('doubt', { id: res.doubt.id });
      else DB.doubts();
    } catch (e) {
      S.say(S.err(e), 'error');
      if (btn) btn.disabled = false;
    }
  };

  // ═════════════════════════ DOUBT DETAIL + ANSWERS ═════════════════════════
  DB.doubt = async function (arg) {
    var id = arg && arg.id;
    if (!id) return S.go('doubts');
    state.composerImage = null;
    state.uploading = false;
    body().innerHTML = '<div class="st-db-empty">Loading doubt</div>';
    try {
      var d = await S.api('/doubts/' + encodeURIComponent(id));
      state.activeDoubt = d.doubt;
      state.comments = d.comments || [];
      renderDetail();
    } catch (e) {
      body().innerHTML =
        '<div class="st-db-dhead"><button class="st-back" data-act="dbBack" aria-label="Back"><i class="ti ti-chevron-left"></i></button><span class="st-db-submeta">Doubt</span></div>' +
        '<div class="st-db-empty">' + esc(S.err(e)) + '</div>';
    }
  };

  function renderDetail() {
    var d = state.activeDoubt;
    if (!d) return;
    var canDel = d.mine || state.isModerator;
    var html =
      '<div class="st-db-dhead">' +
        '<button class="st-back" data-act="dbBack" aria-label="Back"><i class="ti ti-chevron-left"></i></button>' +
        '<div class="st-grow"><div class="st-db-submeta">' + esc(d.subject) + ' · ' + esc(fmtRel(d.createdAt)) + '</div></div>' +
        statusBadge(d.solved) +
      '</div>' +
      '<div class="st-db-detail-card">' +
        '<div class="st-db-card-top">' +
          av(d.authorName) +
          '<div class="st-db-meta"><span class="st-db-author">' + esc(d.authorName) + (d.mine ? ' (you)' : '') + '</span></div>' +
        '</div>' +
        '<h2 class="st-db-detail-title">' + esc(d.title) + '</h2>' +
        (d.body ? '<p class="st-db-detail-body">' + esc(d.body) + '</p>' : '') +
        (d.imageUrl ? '<div class="st-db-fullimg" data-act="dbZoom" data-src="' + esc(d.imageUrl) + '"><img src="' + esc(d.imageUrl) + '" alt="Doubt photo"></div>' : '') +
        '<div class="st-db-actions">' +
          '<button class="st-db-act ' + (d.liked ? 'liked' : '') + '" data-act="dbLike" data-id="' + esc(d.id) + '">' +
            '<i class="ti ' + (d.liked ? 'ti-heart-filled' : 'ti-heart') + '"></i>' +
            '<span class="st-db-num">' + d.likeCount + '</span>' +
          '</button>' +
          (d.mine
            ? '<button class="st-db-solve-btn ' + (d.solved ? 'is-solved' : '') + '" data-act="dbToggleSolve" data-id="' + esc(d.id) + '">' +
                '<i class="ti ' + (d.solved ? 'ti-rotate-2' : 'ti-check') + '"></i>' +
                (d.solved ? 'Reopen doubt' : 'Mark solved') +
              '</button>'
            : '') +
          '<span class="st-db-spacer"></span>' +
          (!d.mine ? '<button class="st-db-icon-btn" data-act="dbReportOpen" data-type="doubt" data-did="' + esc(d.id) + '" aria-label="Report doubt"><i class="ti ti-flag"></i></button>' : '') +
          (canDel ? '<button class="st-db-icon-btn danger" data-act="dbDelDoubt" data-id="' + esc(d.id) + '" aria-label="Delete doubt"><i class="ti ti-trash"></i></button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="st-db-sec-head">Answers <span class="st-db-num">' + state.comments.length + '</span></div>' +
      '<div class="st-db-comments">' +
        (state.comments.length
          ? state.comments.map(function (c) {
              var cCanDel = c.mine || state.isModerator;
              return (
                '<div class="st-db-comment">' +
                  '<div class="st-db-card-top">' +
                    av(c.authorName) +
                    '<div class="st-db-meta">' +
                      '<span class="st-db-author">' + esc(c.authorName) + (c.mine ? ' (you)' : '') + '</span>' +
                      '<span class="st-db-submeta">' + esc(fmtRel(c.createdAt)) + '</span>' +
                    '</div>' +
                    (!c.mine ? '<button class="st-db-icon-btn" data-act="dbReportOpen" data-type="comment" data-did="' + esc(d.id) + '" data-cid="' + esc(c.id) + '" aria-label="Report answer"><i class="ti ti-flag"></i></button>' : '') +
                    (cCanDel ? '<button class="st-db-icon-btn danger" data-act="dbDelComment" data-did="' + esc(d.id) + '" data-cid="' + esc(c.id) + '" aria-label="Delete answer"><i class="ti ti-trash"></i></button>' : '') +
                  '</div>' +
                  (c.text ? '<p class="st-db-comment-text">' + esc(c.text) + '</p>' : '') +
                  (c.imageUrl ? '<div class="st-db-fullimg is-comment" data-act="dbZoom" data-src="' + esc(c.imageUrl) + '"><img src="' + esc(c.imageUrl) + '" alt="Answer photo" loading="lazy"></div>' : '') +
                '</div>'
              );
            }).join('')
          : '<div class="st-db-empty">No answers yet. Share yours below</div>') +
      '</div>' +
      '<div class="st-db-composer">' +
        '<div id="dbReplyPreview"></div>' +
        '<div class="st-db-comp-row">' +
          (state.imageUploadsEnabled
            ? '<label class="st-db-attach" for="dbReplyFile" aria-label="Attach answer photo"><i class="ti ti-photo"></i></label>' +
              '<input id="dbReplyFile" type="file" accept="image/jpeg,image/png,image/gif,image/bmp" style="display:none">'
            : '') +
          '<input id="dbReplyInput" maxlength="1000" placeholder="Write an answer" aria-label="Write an answer">' +
          '<button class="st-db-send" id="dbReplySend" data-act="dbSendComment" data-id="' + esc(d.id) + '" aria-label="Send answer"><i class="ti ti-send"></i></button>' +
        '</div>' +
      '</div>';

    body().innerHTML = html;
    renderReplyPreview();

    var rf = $('dbReplyFile');
    if (rf) {
      rf.addEventListener('change', async function () {
        var file = rf.files && rf.files[0];
        if (!file) return;
        state.uploading = true;
        renderReplyPreview();
        try {
          state.composerImage = await uploadImageFile(file);
        } catch (err) {
          state.composerImage = null;
          S.say(S.err(err), 'error');
        } finally {
          state.uploading = false;
          rf.value = '';
          renderReplyPreview();
        }
      });
    }

    var inp = $('dbReplyInput');
    if (inp) {
      inp.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          ACT.dbSendComment($('dbReplySend'));
        }
      });
    }
  }

  function renderReplyPreview() {
    var box = $('dbReplyPreview');
    if (!box) return;
    if (state.uploading) {
      box.innerHTML = '<div class="st-db-comp-chip"><span>Uploading photo</span></div>';
      return;
    }
    if (state.composerImage) {
      box.innerHTML =
        '<div class="st-db-comp-chip">' +
          '<img src="' + esc(state.composerImage.previewUrl) + '" alt="Attached photo">' +
          '<span>Photo attached</span>' +
          '<button type="button" data-act="dbClearReplyImg" aria-label="Remove attached photo"><i class="ti ti-x"></i></button>' +
        '</div>';
      return;
    }
    box.innerHTML = '';
  }

  ACT.dbBack = function () { S.go('doubts'); };
  ACT.dbZoom = function (el) { showLightbox(el.getAttribute('data-src')); };
  ACT.dbClearReplyImg = function () { state.composerImage = null; renderReplyPreview(); };

  ACT.dbToggleSolve = async function (el) {
    var id = el.getAttribute('data-id');
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(id) + '/solve', 'POST');
      if (state.activeDoubt && state.activeDoubt.id === id) {
        state.activeDoubt.solved = !!res.solved;
        state.activeDoubt.solvedAt = res.solvedAt || null;
        renderDetail();
      }
      S.say(res.solved ? 'Marked as solved' : 'Reopened doubt', 'success');
    } catch (e) { S.say(S.err(e), 'error'); }
  };

  ACT.dbDelDoubt = function (el) {
    var id = el.getAttribute('data-id');
    S.confirm('Delete this doubt and its answers?', async function () {
      try {
        await S.api('/doubts/' + encodeURIComponent(id), 'DELETE');
        S.say('Doubt deleted', 'success');
        S.go('doubts');
      } catch (e) { S.say(S.err(e), 'error'); }
    });
  };

  ACT.dbSendComment = async function (el) {
    if (!el || state.uploading) {
      if (state.uploading) S.say('Photo is still uploading', 'info');
      return;
    }
    var id = el.getAttribute('data-id');
    var inp = $('dbReplyInput');
    var text = inp ? inp.value.trim() : '';
    if (!text && !state.composerImage) return S.say('Write an answer or attach a photo', 'error');

    el.disabled = true;
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(id) + '/comments', 'POST', {
        text: text,
        mediaToken: state.composerImage ? state.composerImage.mediaToken : '',
      });
      if (res && res.comment) state.comments.push(res.comment);
      if (state.activeDoubt) state.activeDoubt.commentCount = state.comments.length;
      state.composerImage = null;
      renderDetail();
    } catch (e) {
      S.say(S.err(e), 'error');
      el.disabled = false;
    }
  };

  ACT.dbDelComment = function (el) {
    var did = el.getAttribute('data-did');
    var cid = el.getAttribute('data-cid');
    S.confirm('Delete this answer?', async function () {
      try {
        await S.api('/doubts/' + encodeURIComponent(did) + '/comments/' + encodeURIComponent(cid), 'DELETE');
        state.comments = state.comments.filter(function (c) { return c.id !== cid; });
        if (state.activeDoubt) state.activeDoubt.commentCount = state.comments.length;
        renderDetail();
      } catch (e) { S.say(S.err(e), 'error'); }
    });
  };

  // ═════════════════════════ REPORT SHEET ═════════════════════════
  var reportTarget = null;
  ACT.dbReportOpen = function (el, ev) {
    if (ev) ev.stopPropagation();
    reportTarget = {
      targetType: el.getAttribute('data-type'),
      doubtId: el.getAttribute('data-did'),
      commentId: el.getAttribute('data-cid') || '',
      reason: 'abuse',
    };
    var reasons = [
      ['abuse', 'Abuse or harassment'],
      ['spam', 'Spam or promotion'],
      ['inappropriate', 'Inappropriate content'],
      ['offtopic', 'Off-topic'],
      ['other', 'Other'],
    ];
    S.sheet(
      '<h2 class="st-db-sheet-title">Report content</h2>' +
      '<p class="st-db-sub">Admins will review this report and can remove content or suspend the account</p>' +
      '<div class="st-db-reasons" id="dbReasons">' +
        reasons.map(function (r, idx) {
          return '<button type="button" class="st-db-reason' + (idx === 0 ? ' on' : '') + '" data-act="dbPickReason" data-r="' + r[0] + '">' + esc(r[1]) + '</button>';
        }).join('') +
      '</div>' +
      '<label class="st-db-field"><span>Additional note (optional)</span><input id="dbReportNote" maxlength="300" placeholder="Add context for moderators"></label>' +
      '<button class="st-db-submit danger" id="dbReportBtn" data-act="dbSubmitReport">Submit report</button>'
    );
  };
  ACT.dbPickReason = function (el) {
    if (!reportTarget) return;
    reportTarget.reason = el.getAttribute('data-r');
    var list = $('dbReasons') ? $('dbReasons').children : [];
    for (var i = 0; i < list.length; i++) list[i].classList.toggle('on', list[i] === el);
  };
  ACT.dbSubmitReport = async function () {
    if (!reportTarget) return;
    var btn = $('dbReportBtn');
    if (btn) btn.disabled = true;
    var detail = ($('dbReportNote') && $('dbReportNote').value || '').trim();
    try {
      await S.api('/doubts/report', 'POST', {
        targetType: reportTarget.targetType,
        doubtId: reportTarget.doubtId,
        commentId: reportTarget.commentId,
        reason: reportTarget.reason,
        detail: detail,
      });
      S.closeSheet();
      S.say('Report sent to admins', 'success');
    } catch (e) {
      S.say(S.err(e), 'error');
      if (btn) btn.disabled = false;
    }
  };

  // ═════════════════════════ ADMIN REPORTS QUEUE ═════════════════════════
  async function loadReports() {
    var feed = $('dbFeed');
    if (!feed) return;
    feed.innerHTML = '<div class="st-db-empty">Loading reports</div>';
    try {
      var d = await S.api('/doubts/admin/reports?status=open');
      var items = d.items || [];
      state.openReportCount = items.length;
      renderFilterChips();
      if (!items.length) {
        feed.innerHTML = '<div class="st-db-empty">No open reports</div>';
        return;
      }
      feed.innerHTML = '<div class="st-db-list">' + items.map(function (r) {
        return (
          '<div class="st-db-card is-report">' +
            '<div class="st-db-card-top">' +
              '<span class="st-db-status is-open">' + esc(r.reason) + '</span>' +
              '<div class="st-db-meta"><span class="st-db-author">' + esc(r.targetType) + ' by ' + esc(r.targetAuthorName) + '</span>' +
              '<span class="st-db-submeta">ID ' + esc(r.targetAuthorId) + ' · reported by ' + esc(r.reporterName) + '</span></div>' +
            '</div>' +
            '<p class="st-db-card-body">' + esc(r.targetPreview || 'Image attachment only') + '</p>' +
            (r.detail ? '<p class="st-db-submeta">Note: ' + esc(r.detail) + '</p>' : '') +
            (r.targetImageUrl ? '<div class="st-db-thumb" data-act="dbZoom" data-src="' + esc(r.targetImageUrl) + '"><img src="' + esc(r.targetImageUrl) + '" alt="Reported media" loading="lazy"></div>' : '') +
            '<div class="st-db-mod-row">' +
              '<button class="st-db-mod-btn" data-act="dbModAct" data-rid="' + esc(r.id) + '" data-a="ignore">Ignore</button>' +
              '<button class="st-db-mod-btn" data-act="dbModAct" data-rid="' + esc(r.id) + '" data-a="delete">Delete</button>' +
              '<button class="st-db-mod-btn" data-act="dbModAct" data-rid="' + esc(r.id) + '" data-a="suspend24h">Suspend 24h</button>' +
              '<button class="st-db-mod-btn" data-act="dbModAct" data-rid="' + esc(r.id) + '" data-a="suspend7d">Suspend 7d</button>' +
              '<button class="st-db-mod-btn danger" data-act="dbModAct" data-rid="' + esc(r.id) + '" data-a="ban">Ban</button>' +
            '</div>' +
          '</div>'
        );
      }).join('') + '</div>';
    } catch (e) {
      feed.innerHTML = '<div class="st-db-empty">' + esc(S.err(e)) + '</div>';
    }
  }

  ACT.dbModAct = function (el) {
    var rid = el.getAttribute('data-rid');
    var action = el.getAttribute('data-a');
    var run = async function () {
      try {
        var res = await S.api('/doubts/admin/reports/' + encodeURIComponent(rid) + '/action', 'POST', { action: action });
        S.say(res.label || 'Action applied', 'success');
        await loadReports();
      } catch (e) { S.say(S.err(e), 'error'); }
    };
    if (action === 'ban') S.confirm('Ban this user from the entire app and delete the post?', run);
    else run();
  };
})();
