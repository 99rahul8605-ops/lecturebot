/**
 * study-doubts.js — Study tab Community (doubts, general posts, polls with live
 * voting, live comments & quoted replies, profile avatars, follow/unfollow,
 * DM photo download, accepted solutions + rank board, reporting & moderation).
 * Extends window.Study (see study.js). Backend: /api/study/doubts/*
 */
(function () {
  var S = window.Study, $ = S.$, esc = S.esc, ACT = S.ACT;
  var DB = S.doubts = {};

  var state = {
    filter: 'all',     // all | doubts | polls | posts | open | solved | following | mine | rankings | reports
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
    replyTo: null,       // { id, authorName, text }
    uploading: false,
    feedSig: '',
    postSig: '',
    commentsSig: '',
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

  function av(name, avatarUrl, sizeClass) {
    var imgHtml = avatarUrl
      ? '<img src="' + esc(avatarUrl) + '" alt="" loading="lazy" onerror="this.remove()">'
      : '';
    return (
      '<span class="st-db-av' + (sizeClass ? ' ' + sizeClass : '') + '" style="background:' + S.avatarColor(name) + '">' +
        '<span class="st-db-av-ini">' + S.initial(name) + '</span>' +
        imgHtml +
      '</span>'
    );
  }

  function postBadge(d) {
    var t = d.postType || 'doubt';
    if (t === 'poll') return '<span class="st-db-status is-poll"><i class="ti ti-chart-bar"></i>Poll</span>';
    if (t === 'post') return '<span class="st-db-status is-post"><i class="ti ti-note"></i>Post</span>';
    return d.solved
      ? '<span class="st-db-status is-solved"><i class="ti ti-circle-check"></i>Solved</span>'
      : '<span class="st-db-status is-open"><i class="ti ti-circle-dot"></i>Open</span>';
  }

  function followBtnHtml(handle, following, mine) {
    if (mine || !handle) return '';
    return (
      '<button class="st-db-follow-btn' + (following ? ' on' : '') + '" data-act="dbFollow" data-h="' + esc(handle) + '">' +
        (following ? 'Following' : 'Follow') +
      '</button>'
    );
  }

  function renderPollBlock(d) {
    if ((d.postType || 'doubt') !== 'poll' || !Array.isArray(d.pollOptions) || !d.pollOptions.length) return '';
    var total = Number(d.totalVotes || 0);
    var showPct = d.myVote !== null && d.myVote !== undefined;
    return (
      '<div class="st-db-poll">' +
        d.pollOptions.map(function (opt) {
          var pct = total > 0 ? Math.round((opt.voteCount / total) * 100) : 0;
          return (
            '<button type="button" class="st-db-poll-opt' + (opt.voted ? ' on' : '') + '" data-act="dbVote" data-did="' + esc(d.id) + '" data-idx="' + opt.index + '">' +
              (showPct ? '<span class="st-db-poll-bar" style="width:' + pct + '%"></span>' : '') +
              '<span class="st-db-poll-txt">' + (opt.voted ? '<i class="ti ti-circle-check"></i>' : '') + esc(opt.text) + '</span>' +
              '<span class="st-db-poll-meta st-db-num">' + (showPct ? pct + '% · ' + opt.voteCount : opt.voteCount) + '</span>' +
            '</button>'
          );
        }).join('') +
        '<div class="st-db-submeta st-db-num">' + total + ' vote' + (total === 1 ? '' : 's') + (showPct ? ' · tap your choice to undo' : ' · tap to vote') + '</div>' +
      '</div>'
    );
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
      '<img src="' + esc(src) + '" alt="Post attachment">';
    el.addEventListener('click', function () { el.remove(); });
    document.body.appendChild(el);
  }

  function openBotDmDirect() {
    var tg = window.Telegram && window.Telegram.WebApp;
    var uname = window._botUsername || '';
    if (!uname) {
      if (tg && typeof tg.close === 'function') tg.close();
      return;
    }
    var url = 'https://t.me/' + uname;
    if (tg && typeof tg.openTelegramLink === 'function') tg.openTelegramLink(url);
    else if (tg && typeof tg.openLink === 'function') tg.openLink(url, { try_instant_view: false });
    else window.open(url, '_blank');
  }

  function showDmPopup(title, subtitle) {
    var existing = $('stDbDmPopup');
    if (existing) existing.remove();
    var el = document.createElement('div');
    el.id = 'stDbDmPopup';
    el.className = 'st-db-popup-wrap';
    el.innerHTML =
      '<div class="st-db-popup-card" role="dialog" aria-modal="true">' +
        '<div class="st-db-popup-ic"><i class="ti ti-brand-telegram"></i></div>' +
        '<h3 class="st-db-popup-title">' + esc(title || 'Post delivered to your DM') + '</h3>' +
        '<p class="st-db-popup-sub">' + esc(subtitle || 'Check your Telegram bot chat for the photo and caption') + '</p>' +
        '<div class="st-db-popup-btns">' +
          '<button type="button" class="st-db-popup-btn" id="dbDmOpenBot">Open bot</button>' +
          '<button type="button" class="st-db-popup-btn is-primary" id="dbDmClose">Done</button>' +
        '</div>' +
      '</div>';
    el.addEventListener('click', function (ev) {
      if (ev.target === el || ev.target.id === 'dbDmClose') el.remove();
      else if (ev.target.id === 'dbDmOpenBot') {
        el.remove();
        openBotDmDirect();
      }
    });
    document.body.appendChild(el);
  }

  // ═════════════════════════ COMMUNITY FEED ═════════════════════════
  var feedPolling = false;
  DB.doubts = async function () {
    body().innerHTML =
      '<div class="st-db-head">' +
        '<div><h2 class="st-db-title">Community</h2><p class="st-db-sub">Share doubts, study posts, and polls</p></div>' +
        '<button class="st-db-primary" data-act="dbAsk"><i class="ti ti-plus"></i>New post</button>' +
      '</div>' +
      '<div class="st-db-search"><i class="ti ti-search"></i><input id="dbSearch" maxlength="80" placeholder="Search community" value="' + esc(state.q) + '" aria-label="Search community"></div>' +
      '<div class="st-db-filters" id="dbFilters"></div>' +
      '<div id="dbFeed"><div class="st-db-empty">Loading community feed</div></div>';

    var searchEl = $('dbSearch');
    var searchTimer = null;
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.q = searchEl.value.trim();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          if (state.filter !== 'reports' && state.filter !== 'rankings') loadFeed(false, false);
        }, 260);
      });
    }

    renderFilterChips();
    if (state.filter === 'reports') await loadReports();
    else if (state.filter === 'rankings') await loadRankings();
    else await loadFeed(false, false);

    // Gentle background refresh so new posts/polls/likes/solved states appear live
    var skipFirstFeedPoll = true;
    S.poll(function () {
      if (skipFirstFeedPoll) { skipFirstFeedPoll = false; return; }
      if (S.tab !== 'doubts') return;
      if (state.filter === 'reports' || state.filter === 'rankings') return;
      if (state.items.length > 20 || feedPolling) return;
      feedPolling = true;
      loadFeed(false, true).finally(function () { feedPolling = false; });
    }, 10000);
  };

  function renderFilterChips() {
    var box = $('dbFilters');
    if (!box) return;
    var chips = [
      ['all', 'All'],
      ['doubts', 'Doubts'],
      ['polls', 'Polls'],
      ['posts', 'Posts'],
      ['open', 'Open'],
      ['solved', 'Solved'],
      ['following', 'Following'],
      ['mine', 'Mine'],
      ['rankings', 'Rankings'],
    ];
    if (state.isModerator) {
      chips.push(['reports', 'Reports' + (state.openReportCount ? ' (' + state.openReportCount + ')' : '')]);
    }
    box.innerHTML = chips.map(function (c) {
      var cls = 'st-db-chip' + (state.filter === c[0] ? ' on' : '') + (c[0] === 'reports' && state.openReportCount ? ' has-alert' : '');
      return '<button class="' + cls + '" data-act="dbFilter" data-f="' + c[0] + '">' + esc(c[1]) + '</button>';
    }).join('');
  }

  function feedSignature(items, hasMore, suspendedUntil, openReportCount) {
    var listSig = (items || []).map(function (d) {
      var pollSig = Array.isArray(d.pollOptions) ? d.pollOptions.map(function (o) { return o.voteCount + (o.voted ? 'v' : ''); }).join(',') : '';
      return [d.id, d.solved ? 1 : 0, d.likeCount, d.liked ? 1 : 0, d.commentCount, d.following ? 1 : 0, pollSig].join(':');
    }).join('|');
    return listSig + '#' + (hasMore ? 1 : 0) + '#' + (suspendedUntil || '') + '#' + Number(openReportCount || 0);
  }

  async function loadFeed(append, quiet) {
    var feed = $('dbFeed');
    if (!feed) return;
    if (!append && !quiet) {
      state.feedSig = '';
      feed.innerHTML = '<div class="st-db-empty">Loading community feed</div>';
    }
    try {
      var qs = '?filter=' + encodeURIComponent(state.filter);
      if (state.q) qs += '&q=' + encodeURIComponent(state.q);
      if (append && state.items.length) {
        qs += '&before=' + encodeURIComponent(state.items[state.items.length - 1].createdAt);
      }
      var d = await S.api('/doubts' + qs);
      if (!$('dbFeed') || S.tab !== 'doubts') return;
      if (state.filter === 'reports' || state.filter === 'rankings') return;
      var nextItems = append ? state.items.concat(d.items || []) : (d.items || []);
      var nextSig = feedSignature(nextItems, !!d.hasMore, d.suspendedUntil || null, d.openReportCount);
      if (quiet && nextSig === state.feedSig) return;
      state.feedSig = nextSig;
      state.isModerator = !!d.isModerator;
      state.openReportCount = Number(d.openReportCount || 0);
      state.suspendedUntil = d.suspendedUntil || null;
      state.suspendReason = d.suspendReason || '';
      state.imageUploadsEnabled = d.imageUploadsEnabled !== false;
      state.myQuota = d.myQuota || null;
      state.hasMore = !!d.hasMore;
      state.items = nextItems;
      renderFilterChips();
      renderFeed();
    } catch (e) {
      if (!quiet && feed) feed.innerHTML = '<div class="st-db-empty">' + esc(S.err(e)) + '</div>';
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
      var emptyMsg = state.q
        ? 'No matching posts found'
        : state.filter === 'following'
          ? 'Follow classmates to see their posts here'
          : 'Nothing posted here yet. Start the conversation';
      html += '<div class="st-db-empty">' + emptyMsg + '</div>';
      feed.innerHTML = html;
      return;
    }
    html += '<div class="st-db-list">' + state.items.map(renderCard).join('') + '</div>';
    if (state.hasMore) {
      html += '<button class="st-db-more" data-act="dbMore">Load older posts</button>';
    }
    feed.innerHTML = html;
  }

  function renderCard(d) {
    return (
      '<article class="st-db-card" data-act="dbOpen" data-id="' + esc(d.id) + '">' +
        '<div class="st-db-card-top">' +
          '<button type="button" class="st-db-user-tap" data-act="dbProfile" data-h="' + esc(d.authorHandle) + '">' +
            av(d.authorName, d.authorAvatarUrl) +
            '<span class="st-db-meta">' +
              '<span class="st-db-author">' + esc(d.authorName) + (d.mine ? ' (you)' : '') + '</span>' +
              '<span class="st-db-submeta">' + esc(d.subject) + ' · ' + esc(fmtRel(d.createdAt)) + '</span>' +
            '</span>' +
          '</button>' +
          followBtnHtml(d.authorHandle, d.following, d.mine) +
          postBadge(d) +
        '</div>' +
        '<h3 class="st-db-card-title">' + esc(d.title) + '</h3>' +
        (d.body ? '<p class="st-db-card-body">' + esc(d.body) + '</p>' : '') +
        renderPollBlock(d) +
        (d.imageUrl ? '<div class="st-db-thumb"><img src="' + esc(d.imageUrl) + '" alt="Post image" loading="lazy"></div>' : '') +
        '<div class="st-db-card-foot">' +
          '<button class="st-db-act ' + (d.liked ? 'liked' : '') + '" data-act="dbLike" data-id="' + esc(d.id) + '" aria-label="Like">' +
            '<i class="ti ' + (d.liked ? 'ti-heart-filled' : 'ti-heart') + '"></i>' +
            '<span class="st-db-num">' + d.likeCount + '</span>' +
          '</button>' +
          '<span class="st-db-stat"><i class="ti ti-message-circle"></i><span class="st-db-num">' + d.commentCount + '</span></span>' +
          '<span class="st-db-spacer"></span>' +
          (d.imageUrl ? '<button class="st-db-icon-btn" data-act="dbSendDm" data-did="' + esc(d.id) + '" aria-label="Download image to DM" title="Send photo to DM"><i class="ti ti-download"></i></button>' : '') +
          (!d.mine ? '<button class="st-db-icon-btn" data-act="dbReportOpen" data-type="doubt" data-did="' + esc(d.id) + '" aria-label="Report post"><i class="ti ti-flag"></i></button>' : '') +
        '</div>' +
      '</article>'
    );
  }

  ACT.dbFilter = function (el) {
    state.filter = el.getAttribute('data-f') || 'all';
    renderFilterChips();
    if (state.filter === 'reports') loadReports();
    else if (state.filter === 'rankings') loadRankings();
    else loadFeed(false, false);
  };
  ACT.dbMore = function () { loadFeed(true, false); };
  ACT.dbOpen = function (el, ev) {
    if (ev && ev.target && ev.target.closest('button')) return;
    S.go('doubt', { id: el.getAttribute('data-id') });
  };

  ACT.dbVote = async function (el, ev) {
    if (ev) ev.stopPropagation();
    var did = el.getAttribute('data-did');
    var idx = Number(el.getAttribute('data-idx'));
    if (!did || !Number.isInteger(idx)) return;
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(did) + '/vote', 'POST', { optionIndex: idx });
      for (var i = 0; i < state.items.length; i++) {
        if (state.items[i].id === did) {
          state.items[i].pollOptions = res.pollOptions || [];
          state.items[i].totalVotes = Number(res.totalVotes || 0);
          state.items[i].myVote = res.myVote;
        }
      }
      if (state.activeDoubt && state.activeDoubt.id === did) {
        state.activeDoubt.pollOptions = res.pollOptions || [];
        state.activeDoubt.totalVotes = Number(res.totalVotes || 0);
        state.activeDoubt.myVote = res.myVote;
        paintDetailBody();
      } else {
        renderFeed();
      }
    } catch (e) { S.say(S.err(e), 'error'); }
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
        paintDetailBody();
      } else {
        renderFeed();
      }
    } catch (e) { S.say(S.err(e), 'error'); }
  };

  // ═════════════════════════ FOLLOW & STUDENT PROFILE ═════════════════════════
  function syncFollowingInState(handle, following) {
    for (var i = 0; i < state.items.length; i++) {
      if (state.items[i].authorHandle === handle) state.items[i].following = following;
    }
    if (state.activeDoubt && state.activeDoubt.authorHandle === handle) {
      state.activeDoubt.following = following;
    }
    for (var j = 0; j < state.comments.length; j++) {
      if (state.comments[j].authorHandle === handle) state.comments[j].following = following;
    }
  }

  ACT.dbFollow = async function (el, ev) {
    if (ev) ev.stopPropagation();
    var handle = el.getAttribute('data-h');
    if (!handle) return;
    el.disabled = true;
    try {
      var res = await S.api('/doubts/users/' + encodeURIComponent(handle) + '/follow', 'POST');
      var following = !!(res && res.following);
      syncFollowingInState(handle, following);
      S.say(following ? 'Following user' : 'Unfollowed user', 'success');
      if (el.getAttribute('data-sheet') === '1') {
        el.classList.toggle('on', following);
        el.textContent = following ? 'Following' : 'Follow';
        var fc = $('dbProfFollowers');
        if (fc && typeof res.followerCount === 'number') fc.textContent = res.followerCount;
        el.disabled = false;
      }
      if (S.tab === 'doubt' && state.activeDoubt) {
        paintDetailBody();
      } else if (S.tab === 'doubts') {
        if (state.filter === 'rankings') loadRankings();
        else if (state.filter === 'following') loadFeed(false, true);
        else renderFeed();
      }
    } catch (e) {
      S.say(S.err(e), 'error');
      el.disabled = false;
    }
  };

  ACT.dbProfile = async function (el, ev) {
    if (ev) ev.stopPropagation();
    var handle = el.getAttribute('data-h');
    if (!handle) return;
    S.sheet('<div class="st-db-empty">Loading profile</div>');
    try {
      var p = await S.api('/doubts/users/' + encodeURIComponent(handle));
      var recentHtml = (p.recentDoubts && p.recentDoubts.length)
        ? '<div class="st-db-sec-head" style="margin-top:12px">Recent posts</div><div class="st-db-prof-list">' +
            p.recentDoubts.map(function (d) {
              return (
                '<button type="button" class="st-db-prof-item" data-act="dbProfOpenDoubt" data-id="' + esc(d.id) + '">' +
                  '<span class="st-db-prof-it">' + esc(d.title) + '</span>' +
                  postBadge(d) +
                '</button>'
              );
            }).join('') +
          '</div>'
        : '<div class="st-db-submeta" style="margin-top:12px">No posts yet</div>';

      S.sheet(
        '<div class="st-db-prof-head">' +
          av(p.name, p.avatarUrl, 'lg') +
          '<div class="st-grow"><h2 class="st-db-sheet-title" style="margin:0">' + esc(p.name) + '</h2>' +
          '<span class="st-db-submeta">' + (p.mine ? 'Your profile' : 'Community member') + '</span></div>' +
          (!p.mine ? '<button class="st-db-follow-btn' + (p.following ? ' on' : '') + '" data-act="dbFollow" data-sheet="1" data-h="' + esc(p.handle) + '">' + (p.following ? 'Following' : 'Follow') + '</button>' : '') +
        '</div>' +
        '<div class="st-db-prof-stats">' +
          '<div><b class="st-db-num" id="dbProfFollowers">' + p.followerCount + '</b><small>Followers</small></div>' +
          '<div><b class="st-db-num">' + p.followingCount + '</b><small>Following</small></div>' +
          '<div><b class="st-db-num">' + p.points + '</b><small>Points</small></div>' +
          '<div><b class="st-db-num">' + p.solvedCount + '</b><small>Solved</small></div>' +
        '</div>' +
        recentHtml
      );
    } catch (e) {
      S.sheet('<div class="st-db-empty">' + esc(S.err(e)) + '</div>');
    }
  };

  ACT.dbProfOpenDoubt = function (el) {
    var id = el.getAttribute('data-id');
    S.closeSheet();
    if (id) S.go('doubt', { id: id });
  };

  // ═════════════════════════ DOWNLOAD IMAGE TO DM ═════════════════════════
  ACT.dbSendDm = async function (el, ev) {
    if (ev) ev.stopPropagation();
    var did = el.getAttribute('data-did');
    var cid = el.getAttribute('data-cid') || '';
    if (!did) return;
    el.disabled = true;
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(did) + '/send-dm', 'POST', cid ? { commentId: cid } : {});
      showDmPopup((res && res.message) || 'Post delivered to your DM', 'Open your Telegram bot chat to view and save the photo with its caption');
    } catch (e) {
      S.say(S.err(e), 'error');
    } finally {
      el.disabled = false;
    }
  };

  // ═════════════════════════ NEW POST / DOUBT / POLL SHEET ═════════════════════════
  var askMedia = null;
  var askUploading = false;
  var askType = 'doubt';
  var pollOptValues = ['', ''];

  function renderPollInputs() {
    var box = $('dbPollOpts');
    if (!box) return;
    box.innerHTML = pollOptValues.map(function (val, idx) {
      return (
        '<div class="st-db-poll-edit">' +
          '<input data-pidx="' + idx + '" maxlength="80" value="' + esc(val) + '" placeholder="Option ' + (idx + 1) + '">' +
          (pollOptValues.length > 2
            ? '<button type="button" class="st-db-icon-btn" data-act="dbRmOpt" data-idx="' + idx + '" aria-label="Remove option"><i class="ti ti-x"></i></button>'
            : '') +
        '</div>'
      );
    }).join('') +
    (pollOptValues.length < 5
      ? '<button type="button" class="st-db-addopt" data-act="dbAddOpt"><i class="ti ti-plus"></i>Add option</button>'
      : '');

    var inputs = box.querySelectorAll('input[data-pidx]');
    for (var i = 0; i < inputs.length; i++) {
      inputs[i].addEventListener('input', function () {
        var idx = Number(this.getAttribute('data-pidx'));
        pollOptValues[idx] = this.value;
      });
    }
  }

  function syncAskTypeUi() {
    var btns = $('dbTypeSeg') ? $('dbTypeSeg').children : [];
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('on', btns[i].getAttribute('data-t') === askType);
    }
    var titleLbl = $('dbTitleLbl');
    var titleInp = $('dbNewTitle');
    var bodyInp = $('dbNewBody');
    var pollWrap = $('dbPollWrap');
    var mediaWrap = $('dbMediaWrap');
    var postBtn = $('dbPostBtn');

    if (askType === 'poll') {
      if (titleLbl) titleLbl.textContent = 'Poll question';
      if (titleInp) titleInp.placeholder = 'Ask something for students to vote on';
      if (bodyInp) bodyInp.placeholder = 'Optional context';
      if (pollWrap) pollWrap.style.display = '';
      if (mediaWrap) mediaWrap.style.display = 'none';
      if (postBtn) postBtn.textContent = 'Create poll';
      renderPollInputs();
    } else if (askType === 'post') {
      if (titleLbl) titleLbl.textContent = 'Post title';
      if (titleInp) titleInp.placeholder = 'Share a tip, note, or update';
      if (bodyInp) bodyInp.placeholder = 'Write your study post';
      if (pollWrap) pollWrap.style.display = 'none';
      if (mediaWrap) mediaWrap.style.display = '';
      if (postBtn) postBtn.textContent = 'Publish post';
    } else {
      if (titleLbl) titleLbl.textContent = 'Doubt title';
      if (titleInp) titleInp.placeholder = 'Summarize your doubt in one line';
      if (bodyInp) bodyInp.placeholder = 'Add context, what you tried, or where you got stuck';
      if (pollWrap) pollWrap.style.display = 'none';
      if (mediaWrap) mediaWrap.style.display = '';
      if (postBtn) postBtn.textContent = 'Post doubt';
    }
  }

  ACT.dbAsk = function () {
    if (state.suspendedUntil) {
      S.say('Your posting is currently suspended', 'error');
      return;
    }
    askMedia = null;
    askUploading = false;
    askType = state.filter === 'polls' ? 'poll' : state.filter === 'posts' ? 'post' : 'doubt';
    pollOptValues = ['', ''];

    var subjList = ((S.me && S.me.subjects) || []).map(function (s) { return s.name; });
    if (subjList.indexOf('General') === -1) subjList.unshift('General');

    S.sheet(
      '<h2 class="st-db-sheet-title">Create in Community</h2>' +
      '<div class="st-seg st-seg-sm" id="dbTypeSeg" style="margin-bottom:12px">' +
        '<button type="button" data-act="dbPickType" data-t="doubt">Doubt</button>' +
        '<button type="button" data-act="dbPickType" data-t="post">Post</button>' +
        '<button type="button" data-act="dbPickType" data-t="poll">Poll</button>' +
      '</div>' +
      '<div class="st-db-subchips" id="dbSubChips">' +
        subjList.slice(0, 8).map(function (name, idx) {
          return '<button type="button" class="st-db-chip' + (idx === 0 ? ' on' : '') + '" data-act="dbPickSub" data-s="' + esc(name) + '">' + esc(name) + '</button>';
        }).join('') +
      '</div>' +
      '<label class="st-db-field"><span>Subject</span><input id="dbNewSub" maxlength="40" value="General" placeholder="Subject or topic"></label>' +
      '<label class="st-db-field"><span id="dbTitleLbl">Doubt title</span><input id="dbNewTitle" maxlength="140" placeholder="Summarize your doubt in one line"></label>' +
      '<div id="dbPollWrap" style="display:none"><div class="st-db-field"><span>Options</span><div id="dbPollOpts" class="st-db-poll-edits"></div></div></div>' +
      '<label class="st-db-field"><span>Details</span><textarea id="dbNewBody" maxlength="1500" rows="3" placeholder="Add context"></textarea></label>' +
      '<div id="dbMediaWrap">' +
      (state.imageUploadsEnabled
        ? '<div class="st-db-upload-row">' +
            '<label class="st-db-upload-btn" for="dbAskFile"><i class="ti ti-photo"></i><span id="dbAskFileLabel">Attach photo</span></label>' +
            '<input id="dbAskFile" type="file" accept="image/jpeg,image/png,image/gif,image/bmp" style="display:none">' +
          '</div>' +
          '<div id="dbAskPreview" class="st-db-preview"></div>'
        : '<div class="st-db-submeta">Photo attachments are not enabled on this server</div>') +
      '</div>' +
      '<button class="st-db-submit" id="dbPostBtn" data-act="dbPostDoubt">Post doubt</button>'
    );

    syncAskTypeUi();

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

  ACT.dbPickType = function (el) {
    askType = el.getAttribute('data-t') || 'doubt';
    syncAskTypeUi();
  };
  ACT.dbAddOpt = function () {
    if (pollOptValues.length < 5) {
      pollOptValues.push('');
      renderPollInputs();
    }
  };
  ACT.dbRmOpt = function (el) {
    var idx = Number(el.getAttribute('data-idx'));
    if (pollOptValues.length > 2 && Number.isInteger(idx)) {
      pollOptValues.splice(idx, 1);
      renderPollInputs();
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

    var payload = {
      postType: askType,
      title: title,
      body: bodyText,
      subject: subject,
      mediaToken: askType !== 'poll' && askMedia ? askMedia.mediaToken : '',
    };
    if (askType === 'poll') {
      var cleanOpts = pollOptValues.map(function (v) { return String(v || '').trim(); }).filter(Boolean);
      if (cleanOpts.length < 2) return S.say('Add at least 2 poll options', 'error');
      payload.pollOptions = cleanOpts;
    }

    var btn = $('dbPostBtn');
    if (btn) btn.disabled = true;
    try {
      var res = await S.api('/doubts', 'POST', payload);
      S.closeSheet();
      S.say(askType === 'poll' ? 'Poll created' : askType === 'post' ? 'Post published' : 'Doubt posted', 'success');
      state.filter = 'all';
      if (res && res.doubt) S.go('doubt', { id: res.doubt.id });
      else DB.doubts();
    } catch (e) {
      S.say(S.err(e), 'error');
      if (btn) btn.disabled = false;
    }
  };

  // ═════════════════════════ DETAIL + LIVE COMMENTS & REPLIES ═════════════════════════
  function postSignature(doubt) {
    if (!doubt) return '';
    var pollSig = Array.isArray(doubt.pollOptions)
      ? doubt.pollOptions.map(function (o) { return o.voteCount + (o.voted ? 'v' : ''); }).join(',')
      : '';
    return [doubt.id, doubt.postType || 'doubt', doubt.solved ? 1 : 0, doubt.likeCount, doubt.liked ? 1 : 0, doubt.following ? 1 : 0, doubt.acceptedCommentId || '', pollSig].join(':');
  }

  function commentItemSig(c, isDoubt, isMyDoubt) {
    return [c.id, c.isSolution ? 1 : 0, c.following ? 1 : 0, isDoubt && isMyDoubt && !c.mine ? 1 : 0].join(':');
  }

  function commentsListSignature(doubt, comments) {
    var isDoubt = !doubt || (doubt.postType || 'doubt') === 'doubt';
    var isMyDoubt = !!(doubt && doubt.mine);
    return (comments || []).map(function (c) { return commentItemSig(c, isDoubt, isMyDoubt); }).join(',');
  }

  DB.doubt = async function (arg) {
    var id = arg && arg.id;
    if (!id) return S.go('doubts');
    state.composerImage = null;
    state.replyTo = null;
    state.uploading = false;
    state.postSig = '';
    state.commentsSig = '';
    body().innerHTML = '<div class="st-db-empty">Loading post</div>';
    try {
      var d = await S.api('/doubts/' + encodeURIComponent(id));
      state.activeDoubt = d.doubt;
      state.comments = d.comments || [];
      mountDetailShell();
      paintDetailBody();

      var detailPolling = false;
      var skipFirstDetailPoll = true;
      S.poll(function () {
        if (skipFirstDetailPoll) { skipFirstDetailPoll = false; return; }
        if (S.tab !== 'doubt' || !state.activeDoubt || state.activeDoubt.id !== id || detailPolling) return;
        detailPolling = true;
        S.api('/doubts/' + encodeURIComponent(id))
          .then(function (fresh) {
            if (S.tab !== 'doubt' || !fresh || !fresh.doubt) return;
            var nextPostSig = postSignature(fresh.doubt);
            var nextCSig = commentsListSignature(fresh.doubt, fresh.comments || []);
            if (nextPostSig !== state.postSig || nextCSig !== state.commentsSig) {
              state.activeDoubt = fresh.doubt;
              state.comments = fresh.comments || [];
              paintDetailBody();
            }
          })
          .catch(function () {})
          .finally(function () { detailPolling = false; });
      }, 3500);
    } catch (e) {
      body().innerHTML =
        '<div class="st-db-dhead"><button class="st-back" data-act="dbBack" aria-label="Back"><i class="ti ti-chevron-left"></i></button><span class="st-db-submeta">Community</span></div>' +
        '<div class="st-db-empty">' + esc(S.err(e)) + '</div>';
    }
  };

  // Mount static shell + reply composer once so live polling never resets the text input
  function mountDetailShell() {
    var d = state.activeDoubt;
    if (!d) return;
    body().innerHTML =
      '<div id="dbDetailHead"></div>' +
      '<div id="dbDetailMain"></div>' +
      '<div id="dbCommentsHead" class="st-db-sec-head"></div>' +
      '<div id="dbCommentsList" class="st-db-comments"></div>' +
      '<div class="st-db-composer" id="dbReplyComposer">' +
        '<div id="dbReplyQuoteBar"></div>' +
        '<div id="dbReplyPreview"></div>' +
        '<div class="st-db-comp-row">' +
          (state.imageUploadsEnabled
            ? '<label class="st-db-attach" for="dbReplyFile" aria-label="Attach photo"><i class="ti ti-photo"></i></label>' +
              '<input id="dbReplyFile" type="file" accept="image/jpeg,image/png,image/gif,image/bmp" style="display:none">'
            : '') +
          '<input id="dbReplyInput" maxlength="1000" placeholder="Write a comment" aria-label="Write a comment">' +
          '<button class="st-db-send" id="dbReplySend" data-act="dbSendComment" data-id="' + esc(d.id) + '" aria-label="Send comment"><i class="ti ti-send"></i></button>' +
        '</div>' +
      '</div>';

    renderReplyBars();

    var rf = $('dbReplyFile');
    if (rf) {
      rf.addEventListener('change', async function () {
        var file = rf.files && rf.files[0];
        if (!file) return;
        state.uploading = true;
        renderReplyBars();
        try {
          state.composerImage = await uploadImageFile(file);
        } catch (err) {
          state.composerImage = null;
          S.say(S.err(err), 'error');
        } finally {
          state.uploading = false;
          rf.value = '';
          renderReplyBars();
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

  function renderCommentHtml(d, c) {
    var isDoubt = (d.postType || 'doubt') === 'doubt';
    var cCanDel = c.mine || state.isModerator;
    var canAccept = isDoubt && d.mine && !c.mine;
    var replySnippet = (c.text || (c.imageUrl ? 'Photo attachment' : '')).slice(0, 100);
    var csig = commentItemSig(c, isDoubt, !!d.mine);
    return (
      '<div class="st-db-comment' + (c.isSolution ? ' is-solution' : '') + '" id="dbc_' + esc(c.id) + '" data-csig="' + esc(csig) + '">' +
        (c.isSolution
          ? '<div class="st-db-sol-banner"><i class="ti ti-award"></i><span>Accepted solution · +10 pts</span></div>'
          : '') +
        '<div class="st-db-card-top">' +
          '<button type="button" class="st-db-user-tap" data-act="dbProfile" data-h="' + esc(c.authorHandle) + '">' +
            av(c.authorName, c.authorAvatarUrl) +
            '<span class="st-db-meta">' +
              '<span class="st-db-author">' + esc(c.authorName) + (c.mine ? ' (you)' : '') + '</span>' +
              '<span class="st-db-submeta">' + esc(fmtRel(c.createdAt)) + '</span>' +
            '</span>' +
          '</button>' +
          (canAccept
            ? '<button class="st-db-acc-btn' + (c.isSolution ? ' on' : '') + '" data-act="dbAcceptAns" data-did="' + esc(d.id) + '" data-cid="' + esc(c.id) + '">' +
                '<i class="ti ' + (c.isSolution ? 'ti-circle-check' : 'ti-check') + '"></i>' +
                (c.isSolution ? 'Accepted' : 'Accept') +
              '</button>'
            : '') +
          '<button class="st-db-icon-btn" data-act="dbReplyTo" data-cid="' + esc(c.id) + '" data-name="' + esc(c.authorName) + '" data-txt="' + esc(replySnippet) + '" aria-label="Reply to comment" title="Reply"><i class="ti ti-corner-up-left"></i></button>' +
          (c.imageUrl ? '<button class="st-db-icon-btn" data-act="dbSendDm" data-did="' + esc(d.id) + '" data-cid="' + esc(c.id) + '" aria-label="Download image to DM" title="Send photo to DM"><i class="ti ti-download"></i></button>' : '') +
          (!c.mine ? '<button class="st-db-icon-btn" data-act="dbReportOpen" data-type="comment" data-did="' + esc(d.id) + '" data-cid="' + esc(c.id) + '" aria-label="Report comment"><i class="ti ti-flag"></i></button>' : '') +
          (cCanDel ? '<button class="st-db-icon-btn danger" data-act="dbDelComment" data-did="' + esc(d.id) + '" data-cid="' + esc(c.id) + '" aria-label="Delete comment"><i class="ti ti-trash"></i></button>' : '') +
        '</div>' +
        (c.replyTo && c.replyTo.commentId
          ? '<button type="button" class="st-db-cquote" data-act="dbJumpC" data-cid="' + esc(c.replyTo.commentId) + '">' +
              '<b>' + esc(c.replyTo.authorName) + '</b>' +
              '<span>' + esc(c.replyTo.text || 'Photo attachment') + '</span>' +
            '</button>'
          : '') +
        (c.text ? '<p class="st-db-comment-text">' + esc(c.text) + '</p>' : '') +
        (c.imageUrl ? '<div class="st-db-fullimg is-comment" data-act="dbZoom" data-src="' + esc(c.imageUrl) + '"><img src="' + esc(c.imageUrl) + '" alt="Comment photo" loading="lazy"></div>' : '') +
      '</div>'
    );
  }

  function syncCommentsDom(d) {
    var listEl = $('dbCommentsList');
    if (!listEl) return;
    var isDoubt = (d.postType || 'doubt') === 'doubt';

    if (!state.comments.length) {
      listEl.innerHTML = '<div class="st-db-empty">No comments yet. Start the discussion below</div>';
      return;
    }

    // Remove empty placeholder if present
    var emptyNode = listEl.querySelector('.st-db-empty');
    if (emptyNode) emptyNode.remove();

    // Remove comments that were deleted remotely/locally
    var validIds = {};
    for (var i = 0; i < state.comments.length; i++) validIds['dbc_' + state.comments[i].id] = true;
    var existingNodes = listEl.children;
    for (var j = existingNodes.length - 1; j >= 0; j--) {
      if (!validIds[existingNodes[j].id]) existingNodes[j].remove();
    }

    // Patch changed comments or append new ones without touching untouched cards/images
    for (var k = 0; k < state.comments.length; k++) {
      var c = state.comments[k];
      var node = $('dbc_' + c.id);
      var wantedSig = commentItemSig(c, isDoubt, !!d.mine);
      if (!node) {
        listEl.insertAdjacentHTML('beforeend', renderCommentHtml(d, c));
      } else if (node.getAttribute('data-csig') !== wantedSig) {
        node.outerHTML = renderCommentHtml(d, c);
      }
    }
  }

  function paintDetailBody() {
    var d = state.activeDoubt;
    if (!d || !$('dbDetailHead')) return;
    var isDoubt = (d.postType || 'doubt') === 'doubt';
    var canDel = d.mine || state.isModerator;

    var nextPostSig = postSignature(d);
    if (nextPostSig !== state.postSig) {
      state.postSig = nextPostSig;
      $('dbDetailHead').innerHTML =
        '<div class="st-db-dhead">' +
          '<button class="st-back" data-act="dbBack" aria-label="Back"><i class="ti ti-chevron-left"></i></button>' +
          '<div class="st-grow"><div class="st-db-submeta">' + esc(d.subject) + ' · ' + esc(fmtRel(d.createdAt)) + '</div></div>' +
          '<span class="st-db-live-dot" title="Live updates active"><i></i>Live</span>' +
          postBadge(d) +
        '</div>';

      $('dbDetailMain').innerHTML =
        '<div class="st-db-detail-card">' +
          '<div class="st-db-card-top">' +
            '<button type="button" class="st-db-user-tap" data-act="dbProfile" data-h="' + esc(d.authorHandle) + '">' +
              av(d.authorName, d.authorAvatarUrl) +
              '<span class="st-db-meta"><span class="st-db-author">' + esc(d.authorName) + (d.mine ? ' (you)' : '') + '</span></span>' +
            '</button>' +
            followBtnHtml(d.authorHandle, d.following, d.mine) +
          '</div>' +
          '<h2 class="st-db-detail-title">' + esc(d.title) + '</h2>' +
          (d.body ? '<p class="st-db-detail-body">' + esc(d.body) + '</p>' : '') +
          renderPollBlock(d) +
          (d.imageUrl ? '<div class="st-db-fullimg" data-act="dbZoom" data-src="' + esc(d.imageUrl) + '"><img src="' + esc(d.imageUrl) + '" alt="Post photo"></div>' : '') +
          '<div class="st-db-actions">' +
            '<button class="st-db-act ' + (d.liked ? 'liked' : '') + '" data-act="dbLike" data-id="' + esc(d.id) + '">' +
              '<i class="ti ' + (d.liked ? 'ti-heart-filled' : 'ti-heart') + '"></i>' +
              '<span class="st-db-num">' + d.likeCount + '</span>' +
            '</button>' +
            (d.imageUrl
              ? '<button class="st-db-act" data-act="dbSendDm" data-did="' + esc(d.id) + '">' +
                  '<i class="ti ti-download"></i><span>Download</span>' +
                '</button>'
              : '') +
            (isDoubt && d.mine
              ? '<button class="st-db-solve-btn ' + (d.solved ? 'is-solved' : '') + '" data-act="dbToggleSolve" data-id="' + esc(d.id) + '">' +
                  '<i class="ti ' + (d.solved ? 'ti-rotate-2' : 'ti-check') + '"></i>' +
                  (d.solved ? 'Reopen doubt' : 'Mark solved') +
                '</button>'
              : '') +
            '<span class="st-db-spacer"></span>' +
            (!d.mine ? '<button class="st-db-icon-btn" data-act="dbReportOpen" data-type="doubt" data-did="' + esc(d.id) + '" aria-label="Report post"><i class="ti ti-flag"></i></button>' : '') +
            (canDel ? '<button class="st-db-icon-btn danger" data-act="dbDelDoubt" data-id="' + esc(d.id) + '" aria-label="Delete post"><i class="ti ti-trash"></i></button>' : '') +
          '</div>' +
        '</div>';
    }

    var nextCSig = commentsListSignature(d, state.comments);
    if (nextCSig !== state.commentsSig) {
      state.commentsSig = nextCSig;
      $('dbCommentsHead').innerHTML = (isDoubt ? 'Answers ' : 'Comments ') + '<span class="st-db-num">' + state.comments.length + '</span>';
      syncCommentsDom(d);
    }
  }

  function renderReplyBars() {
    var qBox = $('dbReplyQuoteBar');
    if (qBox) {
      if (state.replyTo) {
        qBox.innerHTML =
          '<div class="st-db-reply-bar">' +
            '<i class="ti ti-corner-up-left"></i>' +
            '<div class="st-db-rb-txt"><b>Replying to ' + esc(state.replyTo.authorName) + '</b><span>' + esc(state.replyTo.text || 'Photo attachment') + '</span></div>' +
            '<button type="button" data-act="dbCancelReply" aria-label="Cancel reply"><i class="ti ti-x"></i></button>' +
          '</div>';
      } else {
        qBox.innerHTML = '';
      }
    }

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
  ACT.dbClearReplyImg = function () { state.composerImage = null; renderReplyBars(); };

  ACT.dbReplyTo = function (el) {
    state.replyTo = {
      id: el.getAttribute('data-cid'),
      authorName: el.getAttribute('data-name') || 'Student',
      text: el.getAttribute('data-txt') || '',
    };
    renderReplyBars();
    var inp = $('dbReplyInput');
    if (inp) {
      inp.focus();
      inp.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };
  ACT.dbCancelReply = function () {
    state.replyTo = null;
    renderReplyBars();
  };
  ACT.dbJumpC = function (el) {
    var node = $('dbc_' + el.getAttribute('data-cid'));
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.add('flash');
    setTimeout(function () { node.classList.remove('flash'); }, 1200);
  };

  ACT.dbToggleSolve = async function (el) {
    var id = el.getAttribute('data-id');
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(id) + '/solve', 'POST');
      if (state.activeDoubt && state.activeDoubt.id === id) {
        state.activeDoubt.solved = !!res.solved;
        state.activeDoubt.solvedAt = res.solvedAt || null;
        state.activeDoubt.acceptedCommentId = res.acceptedCommentId || null;
        if (!res.solved) {
          state.comments.forEach(function (c) { c.isSolution = false; });
        }
        paintDetailBody();
      }
      S.say(res.solved ? 'Marked as solved' : 'Reopened doubt', 'success');
    } catch (e) { S.say(S.err(e), 'error'); }
  };

  ACT.dbAcceptAns = async function (el) {
    var did = el.getAttribute('data-did');
    var cid = el.getAttribute('data-cid');
    el.disabled = true;
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(did) + '/comments/' + encodeURIComponent(cid) + '/accept', 'POST');
      if (state.activeDoubt && state.activeDoubt.id === did) {
        state.activeDoubt.solved = !!res.solved;
        state.activeDoubt.acceptedCommentId = res.acceptedCommentId || null;
        state.comments.forEach(function (c) {
          c.isSolution = !!res.acceptedCommentId && c.id === res.acceptedCommentId;
        });
        paintDetailBody();
      }
      if (res.acceptedCommentId) {
        S.say('Accepted solution · +' + (res.pointsAwarded || 10) + ' pts to ' + (res.solverName || 'solver'), 'success');
      } else {
        S.say('Solution unaccepted', 'info');
      }
    } catch (e) {
      S.say(S.err(e), 'error');
      el.disabled = false;
    }
  };

  ACT.dbDelDoubt = function (el) {
    var id = el.getAttribute('data-id');
    S.confirm('Delete this post and its comments?', async function () {
      try {
        await S.api('/doubts/' + encodeURIComponent(id), 'DELETE');
        S.say('Post deleted', 'success');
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
    if (!text && !state.composerImage) return S.say('Write a comment or attach a photo', 'error');

    el.disabled = true;
    try {
      var res = await S.api('/doubts/' + encodeURIComponent(id) + '/comments', 'POST', {
        text: text,
        mediaToken: state.composerImage ? state.composerImage.mediaToken : '',
        replyToId: state.replyTo ? state.replyTo.id : '',
      });
      if (res && res.comment) state.comments.push(res.comment);
      if (state.activeDoubt) state.activeDoubt.commentCount = state.comments.length;
      state.composerImage = null;
      state.replyTo = null;
      if (inp) inp.value = '';
      renderReplyBars();
      paintDetailBody();
    } catch (e) {
      S.say(S.err(e), 'error');
    } finally {
      el.disabled = false;
    }
  };

  ACT.dbDelComment = function (el) {
    var did = el.getAttribute('data-did');
    var cid = el.getAttribute('data-cid');
    S.confirm('Delete this comment?', async function () {
      try {
        await S.api('/doubts/' + encodeURIComponent(did) + '/comments/' + encodeURIComponent(cid), 'DELETE');
        state.comments = state.comments.filter(function (c) { return c.id !== cid; });
        if (state.activeDoubt) {
          if (state.activeDoubt.acceptedCommentId === cid) {
            state.activeDoubt.acceptedCommentId = null;
            state.activeDoubt.solved = false;
          }
          state.activeDoubt.commentCount = state.comments.length;
        }
        paintDetailBody();
      } catch (e) { S.say(S.err(e), 'error'); }
    });
  };

  // ═════════════════════════ SOLVER RANK BOARD ═════════════════════════
  async function loadRankings() {
    var feed = $('dbFeed');
    if (!feed) return;
    feed.innerHTML = '<div class="st-db-empty">Loading rankings</div>';
    try {
      var d = await S.api('/doubts/leaderboard');
      if (!$('dbFeed') || state.filter !== 'rankings') return;
      var me = d.me || { rank: null, name: 'You', points: 0, solvedCount: 0, followerCount: 0, followingCount: 0 };
      var items = d.items || [];
      var html =
        '<div class="st-db-rank-me">' +
          av(me.name, me.avatarUrl, 'lg') +
          '<div class="st-db-meta">' +
            '<span class="st-db-author">' + esc(me.name) + '</span>' +
            '<span class="st-db-submeta">' +
              (me.rank ? 'Rank #' + me.rank : 'Unranked') +
              ' · <span class="st-db-num">' + me.solvedCount + '</span> solved' +
              ' · <span class="st-db-num">' + (me.followerCount || 0) + '</span> followers' +
            '</span>' +
          '</div>' +
          '<div class="st-db-pts"><b class="st-db-num">' + me.points + '</b><small>pts</small></div>' +
        '</div>' +
        '<div class="st-db-submeta" style="margin:2px 0 8px">Earn +' + (d.pointsPerSolve || 10) + ' pts whenever a doubt author accepts your answer</div>';

      if (!items.length) {
        html += '<div class="st-db-empty">No solved rankings yet. Answer a doubt to top the board</div>';
      } else {
        html += '<div class="st-db-list">' + items.map(function (u) {
          return (
            '<div class="st-db-rank-row' + (u.mine ? ' me' : '') + '">' +
              '<span class="st-db-rnum st-db-num' + (u.rank <= 3 ? ' top' : '') + '">#' + u.rank + '</span>' +
              '<button type="button" class="st-db-user-tap" data-act="dbProfile" data-h="' + esc(u.handle) + '">' +
                av(u.name, u.avatarUrl) +
                '<span class="st-db-meta">' +
                  '<span class="st-db-author">' + esc(u.name) + (u.mine ? ' (you)' : '') + '</span>' +
                  '<span class="st-db-submeta"><span class="st-db-num">' + u.solvedCount + '</span> doubt' + (u.solvedCount === 1 ? '' : 's') + ' solved</span>' +
                '</span>' +
              '</button>' +
              followBtnHtml(u.handle, u.following, u.mine) +
              '<div class="st-db-pts"><b class="st-db-num">' + u.points + '</b><small>pts</small></div>' +
            '</div>'
          );
        }).join('') + '</div>';
      }
      feed.innerHTML = html;
    } catch (e) {
      if (feed) feed.innerHTML = '<div class="st-db-empty">' + esc(S.err(e)) + '</div>';
    }
  }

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
