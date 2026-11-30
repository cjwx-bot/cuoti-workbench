/* 错题本 Web App
 * 数据层：默认 localStorage（保留图片 dataURL），抽象为 Store 接口。
 * 云同步：CloudAdapter 预留，未来开通 WorkBuddy 云服务后接入即可无缝切换。
 */
(function () {
  'use strict';

  var SUBJECTS = ['语文','数学','英语','物理','化学','生物','政治','历史','地理'];
  var DIFFICULTIES = ['基础','中等','较难'];
  var ERROR_TYPES = ['概念不清','计算失误','审题偏差','粗心马虎','方法不会'];
  var MASTERY = { unmastered:'未掌握', reviewing:'巩固中', mastered:'已掌握' };
  var STORAGE_KEY = 'cuoti-web-v1';
  var OCR_KEY_STORAGE = 'cuoti-ocrspace-key';   // 用户自填的云端OCR key（仅存本机）
  var OCR_CONSENT_STORAGE = 'cuoti-cloud-ocr-consent';
  var OCRSPACE_DEFAULT_KEY = 'helloworld';     // 官方公共测试key（有速率限制，仅测试用）
  var BANK_URL = 'questions.json';             // 公共题库（只读，不含学生数据）
  // 视觉大模型：经腾讯云云函数代理（Key 藏服务端，学生端零配置，页面不接触 Key）。
  // 代理地址：https://1489831703-6i0co46ws5.ap-guangzhou.tencentscf.com
  var VISION_ENDPOINT = 'https://1489831703-6i0co46ws5.ap-guangzhou.tencentscf.com';
  var VISION_PROXY_TOKEN = 'cuoti-vision-2026'; // 代理共享口令（非密钥，仅挡随意扫接口的陌生人，与云函数一致）
  var VISION_MODELS = ['Qwen/Qwen3-VL-8B-Instruct', 'Qwen/Qwen3-VL-30B-A3B-Instruct'];
  var VISION_CONSENT_STORAGE = 'cuoti-vision-consent';

  /* ============ 数据层 ============ */
  var Store = {
    _read: function () {
      try {
        var raw = localStorage.getItem(STORAGE_KEY);
        var arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr : [];
      } catch (e) { return []; }
    },
    _write: function (items) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(items)); return true; }
      catch (e) { App.toast('存储空间不足，请删除部分带图错题'); return false; }
    },
    list: function () { return this._read().sort(function(a,b){ return (b.updatedAt||0)-(a.updatedAt||0); }); },
    get: function (id) {
      var all = this._read();
      for (var i=0;i<all.length;i++){ if (String(all[i].id)===String(id)) return all[i]; }
      return null;
    },
    create: function (data) {
      var items = this._read();
      var now = Date.now();
      data.id = String(now) + '-' + Math.floor(Math.random()*10000);
      data.createdAt = now; data.updatedAt = now;
      items.unshift(data);
      this._write(items); return data;
    },
    update: function (id, patch) {
      var items = this._read();
      for (var i=0;i<items.length;i++){
        if (String(items[i].id)===String(id)) {
          items[i] = Object.assign({}, items[i], patch, {updatedAt:Date.now()});
          this._write(items); return items[i];
        }
      }
      return null;
    },
    remove: function (id) {
      var items = this._read().filter(function(x){ return String(x.id)!==String(id); });
      this._write(items);
    },
    replaceAll: function (items) { this._write(items); },
    count: function () { return this._read().length; }
  };

  /* 云同步适配器（预留）：开通云服务后，把 Store 的方法替换为 cloud.database 调用即可。
     页面层只调用 Store.list/create/update/remove，不感知底层是本地还是云。 */
  var CloudAdapter = {
    enabled: false,
    cloud: null,
    init: function (publicConfig) {
      /* if (window.WorkBuddyCloud) {
        this.cloud = WorkBuddyCloud.createWorkBuddyCloud({
          endpoint: publicConfig.endpoint,
          oauthRelayBaseUrl: publicConfig.oauthRelayBaseUrl,
          publishableKey: publicConfig.publishableKey
        });
        this.enabled = true;
      } */
    }
  };

  /* ============ 应用 ============ */
  var App = {
    editingId: '',
    currentImage: '',
    quizQueue: [], quizIndex: 0, quizShowAnswer: false, quizResult:{mastered:0,again:0},

    init: function () {
      this.fillSelect('f-diff-filter', DIFFICULTIES, '全部难度');
      this.fillSelect('f-error', ERROR_TYPES, '全部错因');
      this.fillSelect('f-errtype', ERROR_TYPES);
      this.fillSelect('bank-subject', SUBJECTS, '全部学科');
      var savedKey = localStorage.getItem(OCR_KEY_STORAGE) || '';
      var keyInput = document.getElementById('ocr-key');
      if (keyInput) keyInput.value = savedKey;
      this.renderList();
      this.loadBank();
      this.loadFromQuery();
    },

    fillSelect: function (id, options, allLabel) {
      var el = document.getElementById(id);
      if (!el) return;
      el.innerHTML = '';
      if (allLabel) {
        var o0 = document.createElement('option'); o0.value=''; o0.textContent=allLabel; el.appendChild(o0);
      }
      options.forEach(function (op) {
        var o = document.createElement('option');
        o.value = op; o.textContent = op; el.appendChild(o);
      });
    },

    go: function (page) {
      var pages = ['home','add','review','stats','bank'];
      pages.forEach(function(p){ var el=document.getElementById('page-'+p); if(el) el.classList.toggle('on', p===page); });
      ['home','add','review','stats'].forEach(function(p){ var el=document.getElementById('tab-'+p); if(el) el.classList.toggle('on', p===page); });
      window.scrollTo(0,0);
      if (page==='home') this.renderList();
      if (page==='stats') this.renderStats();
      if (page==='review') this.renderReview();
      if (page==='bank') this.renderBank();
      if (page==='add' && !this.editingId) this.resetForm();
    },

    toast: function (msg) {
      var t = document.getElementById('toast');
      t.textContent = msg; t.classList.remove('hidden');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(function(){ t.classList.add('hidden'); }, 2200);
    },

    /* ---------- 列表 ---------- */
    renderList: function () {
      var keyword = (document.getElementById('f-keyword')||{}).value || '';
      var diffFilter = (document.getElementById('f-diff-filter')||{}).value || '';
      var error = (document.getElementById('f-error')||{}).value || '';
      keyword = keyword.trim().toLowerCase();

      var items = Store.list().filter(function(it){
        if (diffFilter && it.difficulty!==diffFilter) return false;
        if (error && it.errorType!==error) return false;
        if (keyword) {
          var hay = [it.questionText,it.myAnswer,it.correctAnswer].concat(it.knowledgePoints||[]).join(' ').toLowerCase();
          if (hay.indexOf(keyword)===-1) return false;
        }
        return true;
      });

      var area = document.getElementById('list-area');
      if (items.length===0) {
        area.innerHTML = '<div class="state"><div class="big">○</div><h3>还没有错题</h3><p>点击上方「录入错题」，拍下第一道题</p></div>';
        return;
      }
      var html = items.map(function(it){
        var tags = (it.knowledgePoints||[]).slice(0,3).join(' · ');
        // 题干：新版存 questionHtml 直接按富文本渲染；老数据用纯文本转义兜底
        var qHtml = it.questionHtml ? sanitizeRichHtml(it.questionHtml) : esc(it.questionText || '');
        if (!qHtml) qHtml = '<span style="color:var(--hint)">（见题目照片）</span>';
        var mKey = it.mastery || 'unmastered';
        var mClass = mKey==='mastered'?'b-mastered':(mKey==='reviewing'?'b-reviewing':'b-unmastered');
        var d = new Date(it.updatedAt||Date.now());
        var time = (d.getMonth()+1)+'-'+d.getDate();
        var img = it.imagePath ? '<img class="thumb" src="'+it.imagePath+'" onclick="event.stopPropagation();App.viewImage(\''+it.id+'\')">' : '';
        // 同步展示字段：错因 / 难度 / 我的错答 / 正确答案解析
        var detail = '';
        detail += '<div class="detail-row"><span class="dk">错因</span><span class="dv">'+esc(it.errorType||'未标注')+'</span></div>';
        detail += '<div class="detail-row"><span class="dk">难度</span><span class="dv">'+esc(it.difficulty||'未标注')+'</span></div>';
        if (it.myAnswer) detail += '<div class="detail-row wrong"><span class="dk">我的错答</span><span class="dv">'+esc(it.myAnswer)+'</span></div>';
        if (it.correctAnswer) detail += '<div class="detail-row right"><span class="dk">正确答案</span><span class="dv">'+esc(it.correctAnswer)+'</span></div>';
        return '<div class="card" onclick="App.edit(\''+it.id+'\')">'+
          '<div class="card-head">'+
            '<span class="badge b-subject">'+esc(it.subject||'未分类')+'</span>'+
            '<span class="badge '+mClass+'">'+MASTERY[mKey]+'</span>'+
            '<span class="card-time">'+time+'</span>'+
          '</div>'+
          '<div class="card-body">'+img+'<div class="card-text">'+
            '<div class="qtext">'+qHtml+'</div>'+
            (tags?'<div class="tags">'+esc(tags)+'</div>':'')+
          '</div></div>'+
          detail+
          '<div class="card-foot"><span>已复习 '+(it.reviewCount||0)+' 次</span><span class="edit">点击编辑 ›</span></div>'+
          '<div class="card-tools" onclick="event.stopPropagation()">'+
            '<button type="button" onclick="App.showSimilar(\''+it.id+'\')">◇ 找类似题</button>'+
            '<button type="button" onclick="App.openExport(\''+it.id+'\')">↓ 导出本题</button>'+
          '</div>'+
        '</div>';
      }).join('');
      area.innerHTML = html;
    },

    viewImage: function (id) {
      var it = Store.get(id);
      if (it && it.imagePath) window.open(it.imagePath, '_blank');
    },

    /* ---------- 表单 ---------- */
    resetForm: function () {
      this.editingId = '';
      this.currentImage = '';
      document.getElementById('add-title').textContent = '录入错题';
      document.getElementById('f-question').innerHTML = '';
      document.getElementById('f-myanswer').value = '';
      document.getElementById('f-correct').value = '';
      document.getElementById('f-knowledge').value = '';
      document.getElementById('f-source').value = '';
      document.getElementById('f-errtype').value = ERROR_TYPES[0];
      document.getElementById('f-diff').value = '基础';
      document.getElementById('f-mastery').value = 'unmastered';
      document.getElementById('mastery-field').classList.add('hidden');
      document.getElementById('preview').classList.add('hidden');
      document.getElementById('imgbox').classList.remove('hidden');
      document.getElementById('del-btn').classList.add('hidden');
      document.getElementById('ocr-status').textContent = '拍照后点云端识别，结果会自动填入题干';
      this.clearOCRReview();
    },

    clearOCRReview: function () {
      var r = document.getElementById('ocr-result');
      if (r) r.value = '';
      var rv = document.getElementById('ocr-review');
      if (rv) rv.classList.add('hidden');
      var cf = document.getElementById('ocr-conf');
      if (cf) cf.textContent = '';
    },

    edit: function (id) {
      var it = Store.get(id);
      if (!it) return;
      this.editingId = id;
      this.currentImage = it.imagePath || '';
      document.getElementById('add-title').textContent = '编辑错题';
      document.getElementById('f-question').innerHTML = it.questionHtml || esc(it.questionText || '');
      document.getElementById('f-myanswer').value = it.myAnswer || '';
      document.getElementById('f-correct').value = it.correctAnswer || '';
      document.getElementById('f-knowledge').value = (it.knowledgePoints||[]).join('、');
      document.getElementById('f-source').value = it.source || '';
      document.getElementById('f-errtype').value = it.errorType || ERROR_TYPES[0];
      document.getElementById('f-diff').value = it.difficulty || '基础';
      document.getElementById('f-mastery').value = it.mastery || 'unmastered';
      document.getElementById('mastery-field').classList.remove('hidden');
      document.getElementById('del-btn').classList.remove('hidden');
      if (this.currentImage) {
        document.getElementById('preview').src = this.currentImage;
        document.getElementById('preview').classList.remove('hidden');
        document.getElementById('imgbox').classList.add('hidden');
      } else {
        document.getElementById('preview').classList.add('hidden');
        document.getElementById('imgbox').classList.remove('hidden');
      }
      document.getElementById('ocr-status').textContent = '拍照后点云端识别，结果会自动填入题干';
      this.clearOCRReview();
      this.go('add');
    },

    onImage: function (event) {
      var file = event.target.files[0];
      if (!file) return;
      var self = this;
      var reader = new FileReader();
      reader.onload = function (e) {
        var raw = e.target.result;
        var img = new Image();
        img.onload = function () {
          try {
            self._pickedImg = img; // 留存原图，供识别失败时降档重试
            self.compressToLimit(img, 400, function (data, kb) {
              self.currentImage = data;
              self.showPickedImage(kb);
            });
          } catch (ce) {
            self.currentImage = raw;
            self.showPickedImage();
          }
        };
        // onload 不触发时（部分微信 WebView 对 base64 图片解码异常），用 FileReader 原始 dataURL 再试一次
        img.onerror = function () {
          var img2 = new Image();
          img2.onload = function () {
            try {
              self._pickedImg = img2;
              self.compressToLimit(img2, 400, function (data, kb) {
                self.currentImage = data; self.showPickedImage(kb);
              });
            } catch (ce2) { self.currentImage = raw; self.showPickedImage(); }
          };
          img2.onerror = function () { self.currentImage = raw; self.showPickedImage(); };
          img2.src = raw;
        };
        img.src = raw;
      };
      reader.readAsDataURL(file);
    },

    // 多级强制压缩：逐级降低边长与质量，直到 JPEG 体积 ≤ maxKB，避免微信 WebView 因超大 body 报 Load failed。
    compressToLimit: function (img, maxKB, callback) {
      var sides = [1400, 1200, 1000, 820, 680];
      var quals = [0.78, 0.72, 0.66, 0.58, 0.5];
      var best = null;
      function step(i) {
        if (i >= sides.length) { callback(best.data, best.kb); return; }
        var w = img.width, h = img.height;
        var scale = Math.min(1, sides[i] / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
        var canvas = document.createElement('canvas');
        canvas.width = cw; canvas.height = ch;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        var data = canvas.toDataURL('image/jpeg', quals[i]);
        var kb = Math.round(data.length * 0.75 / 1024);
        if (!best || kb < best.kb) best = { data: data, kb: kb };
        if (kb <= maxKB) { callback(data, kb); return; }
        step(i + 1);
      }
      step(0);
    },

    showPickedImage: function (kb) {
      var p = document.getElementById('preview');
      p.src = this.currentImage; p.classList.remove('hidden');
      document.getElementById('imgbox').classList.add('hidden');
      this.clearOCRReview();
      if (typeof kb !== 'number') kb = Math.round(this.currentImage.length * 0.75 / 1024);
      this.currentImageKB = kb;
      var st = document.getElementById('ocr-status');
      if (st) st.textContent = '图片已就绪（已压缩至 ' + kb + ' KB），可点视觉识别或普通云端识别';
      this.toast('图片已就绪（已压缩至 ' + kb + ' KB），可点视觉识别');
    },

    previewImg: function () {
      if (this.currentImage) window.open(this.currentImage, '_blank');
    },

    save: function () {
      var qHtml = sanitizeRichHtml(document.getElementById('f-question').innerHTML);
      var qText = richHtmlToText(qHtml).trim();
      if (!qText && !this.currentImage) { this.toast('请拍照或填写题干'); return; }
      var old = this.editingId ? Store.get(this.editingId) : null;
      var data = {
        imagePath: this.currentImage,
        questionText: qText,
        questionHtml: qHtml,
        subject: (old && old.subject) || '未分类',
        grade: (old && old.grade) || '未分类',
        errorType: document.getElementById('f-errtype').value,
        difficulty: document.getElementById('f-diff').value,
        myAnswer: document.getElementById('f-myanswer').value.trim(),
        correctAnswer: document.getElementById('f-correct').value.trim(),
        knowledgePoints: document.getElementById('f-knowledge').value.split(/[、,，\s]+/).map(function(s){return s.trim();}).filter(Boolean),
        source: document.getElementById('f-source').value.trim()
      };
      var saved = null, isNew = false;
      if (this.editingId) {
        data.mastery = document.getElementById('f-mastery').value;
        saved = Store.update(this.editingId, data);
        this.toast('已更新');
      } else {
        data.mastery = 'unmastered';
        saved = Store.create(data);
        isNew = true;
        this.toast('已收入错题库');
      }
      this.editingId = '';
      this.go('home');
      // 新收录后按错因自动推荐类似题（编辑更新不打断用户）
      if (isNew && saved && saved.id) this.showSimilar(saved.id);
    },

    del: function () {
      if (!this.editingId) return;
      var self = this;
      if (confirm('确认删除这道错题？删除后不可恢复。')) {
        Store.remove(this.editingId);
        self.editingId = '';
        self.toast('已删除');
        self.go('home');
      }
    },

    /* ---------- OCR 后处理与校对（云端识别共用） ---------- */

    // 后处理校正：全角半角、中文断行合并、数学符号规范、杂讯清理
    postProcessOCR: function (text, mode) {
      var s = String(text || '');
      // 全角数字/字母 → 半角
      s = s.replace(/[\uFF10-\uFF19]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
      s = s.replace(/[\uFF21-\uFF3A]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
      s = s.replace(/[\uFF41-\uFF5A]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
      // 全角运算符 → 规范符号（全角括号在中文题干保留，仅公式模式转半角）
      s = s.replace(/\uFF1D/g, '=').replace(/\uFF0B/g, '+').replace(/\uFF0D/g, '-')
           .replace(/\uFF0A/g, '×').replace(/\uFF0F/g, '/');
      // 数字×数字（OCR 常把乘号识别成字母 x/X）
      s = s.replace(/(\d)\s*[xX]\s*(\d)/g, '$1×$2');
      // 中文之间的多余空格
      s = s.replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, '$1$2');
      // 断行合并：行尾中文/中文标点 + 下行中文或左括号 → 合并（题干常见被拆行）
      var lines = s.split('\n');
      var merged = [];
      for (var i = 0; i < lines.length; i++) {
        var cur = lines[i].trim();
        if (!cur) {
          // 空行作为段落分隔，最多保留一个，且不在开头
          if (merged.length && merged[merged.length - 1] !== '') merged.push('');
          continue;
        }
        var prev = merged.length ? merged[merged.length - 1] : '';
        if (prev && /[\u4e00-\u9fa5，。；：、？！）]$/.test(prev) &&
            /^[（(\u4e00-\u9fa5]/.test(cur)) {
          merged[merged.length - 1] = prev + cur;
        } else { merged.push(cur); }
      }
      while (merged.length && merged[0] === '') merged.shift();
      while (merged.length && merged[merged.length - 1] === '') merged.pop();
      s = merged.join('\n');
      // 公式模式额外规范
      if (mode === 'formula') {
        s = s.replace(/\uFF08/g, '(').replace(/\uFF09/g, ')')
             .replace(/<=/g, '≤').replace(/>=/g, '≥').replace(/<>/g, '≠');
      }
      return s;
    },

    // 把纯文本以 HTML 富文本形式写入题干：转义防注入，换行转 <br>，全部内容不截断
    fillQuestionHtml: function (text, append) {
      var el = document.getElementById('f-question');
      if (!el || !text) return;
      var html = sanitizeRichHtml(esc(text).replace(/\n/g, '<br>'));
      if (append && el.innerHTML.trim()) {
        el.innerHTML = el.innerHTML.replace(/(<br\s*\/?\s*>|\s)+$/, '') + '<br>' + html;
      } else {
        el.innerHTML = html;
      }
    },

    // 把校对区结果填入富文本题干（replace）或追加（append）
    applyOCR: function (append) {
      var text = document.getElementById('ocr-result').value.trim();
      if (!text) { this.toast('校对区为空'); return; }
      this.fillQuestionHtml(text, append);
      this.toast(append ? '已追加到题干' : '已填入题干');
      try { document.getElementById('f-question').focus(); } catch (e) {}
    },

    // 富文本工具栏命令（加粗/上下标/标红等）
    richCmd: function (cmd, val) {
      var el = document.getElementById('f-question');
      if (!el) return;
      try { el.focus(); document.execCommand(cmd, false, val || null); } catch (e) {}
    },

    // 在校对区光标处插入数学符号
    insertSymbol: function (sym) {
      var el = document.getElementById('ocr-result');
      var s = el.selectionStart, e = el.selectionEnd;
      var v = el.value;
      el.value = v.slice(0, s) + sym + v.slice(e);
      var pos = s + sym.length;
      el.focus();
      try { el.setSelectionRange(pos, pos); } catch (err) {}
    },

    /* ---------- 云端 OCR（OCR.space，识别率更高，但照片会上传到第三方） ---------- */
    getOCRKey: function () {
      return (localStorage.getItem(OCR_KEY_STORAGE) || '').trim() || OCRSPACE_DEFAULT_KEY;
    },
    saveOCRKey: function () {
      var v = (document.getElementById('ocr-key').value || '').trim();
      if (v) {
        localStorage.setItem(OCR_KEY_STORAGE, v);
        this.toast('已保存 API Key（仅存本机）');
      } else {
        localStorage.removeItem(OCR_KEY_STORAGE);
        this.toast('已清除，恢复使用公共测试 key');
      }
    },

    runCloudOCR: function () {
      var self = this;
      if (!this.currentImage) { this.toast('请先选择照片'); return; }

      // 首次使用需知情同意（照片将上传到第三方服务器）
      var consented = localStorage.getItem(OCR_CONSENT_STORAGE) === '1';
      if (!consented) {
        var ok = confirm('云端识别说明\n\n· 题目照片将上传到第三方服务 OCR.space 进行识别\n· 识别完成后网页不会保存照片副本，但第三方会短暂处理该图片\n· 若不希望照片外传，请手动录入题干\n\n是否同意并继续？');
        if (!ok) return;
        localStorage.setItem(OCR_CONSENT_STORAGE, '1');
      }

      var btn = document.getElementById('ocr-cloud-btn');
      var status = document.getElementById('ocr-status');
      var confEl = document.getElementById('ocr-conf');
      var review = document.getElementById('ocr-review');
      btn.disabled = true; review.classList.add('hidden'); confEl.textContent = '';
      status.textContent = '正在上传并识别（云端）…';

      // dataURL → base64（OCR.space 接受带 data:image 前缀的 base64Image）
      var base64 = this.currentImage;
      var lang = (document.getElementById('ocr-lang') || {}).value || 'chs';
      var engine = (document.getElementById('ocr-engine') || {}).value || '2';
      var form = new FormData();
      form.append('apikey', this.getOCRKey());
      form.append('base64Image', base64);
      form.append('language', lang);
      form.append('isOverlayRequired', 'false');
      form.append('OCREngine', engine);
      form.append('scale', 'true');
      form.append('detectOrientation', 'true');

      fetch('https://api.ocr.space/parse/image', { method: 'POST', body: form })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (res) {
          if (res.IsErroredOnProcessing) {
            var em = (res.ErrorMessage && (Array.isArray(res.ErrorMessage) ? res.ErrorMessage.join('；') : res.ErrorMessage)) || '识别失败';
            throw new Error(em);
          }
          var results = res.ParsedResults || [];
          var raw = results.map(function (x) { return x.ParsedText || ''; }).join('\n');
          var text = self.postProcessOCR(raw, 'general').replace(/\n{2,}/g, '\n').trim();
          if (!text) { status.textContent = '未识别到文字，请换张更清晰的照片'; self.toast('未识别到文字'); return; }
          // 关键：识别后自动把全部内容以 HTML 富文本形式填入题干，并滚动到题干让用户看到
          self.fillQuestionHtml(text, false);
          document.getElementById('ocr-result').value = text;
          review.classList.remove('hidden');
          confEl.innerHTML = '<b style="color:var(--green)">云端识别完成 · 已自动填入题干</b>' +
            (self.getOCRKey() === OCRSPACE_DEFAULT_KEY ? ' · 使用公共测试key（有速率限制）' : '');
          status.textContent = '识别完成，全部内容已填入下方题干';
          self.toast('识别完成，已填入题干');
          try {
            var q = document.getElementById('f-question');
            q.scrollIntoView({ behavior: 'smooth', block: 'center' });
            q.classList.add('ocr-flash');
            setTimeout(function () { q.classList.remove('ocr-flash'); }, 1200);
          } catch (e) {}
        })
        .catch(function (err) {
          var msg = String(err && err.message || err);
          status.textContent = '云端识别失败：' + msg.slice(0, 40);
          self.toast('云端识别失败，请手动输入或重试');
          console.error(err);
        })
        .then(function () { btn.disabled = false; });
    },

    /* ---------- 视觉大模型 OCR（经 Cloudflare 代理，Key 藏服务端，页面零配置） ---------- */

    /* ---------- 视觉模型 Key（仅存本机浏览器，不进公开源码） ---------- */
    // 视觉识别 Prompt：要求输出纯 HTML 片段，分数用 .frac 结构，保留题号与选项
    VISION_PROMPT: '这是一道中国初中数学题的照片。请把【印刷体题干】完整转录为 HTML 富文本片段，严格遵循：\n' +
      '1. 只输出题干的 HTML，不要任何解释、不要 markdown 代码块、不要引言。\n' +
      '2. 分数必须写成 <span class="frac"><span class="n">分子</span><span class="d">分母</span></span>，例如 5/8 写成 <span class="frac"><span class="n">5</span><span class="d">8</span></span>。\n' +
      '3. 上标用 <sup>，下标用 <sub>；根号用 √ 符号；乘号用 ×，除号用 ÷。\n' +
      '4. 保留题号（如"6."）、括号、单位、选项（A/B/C/D）与换行；换行用 <br>。\n' +
      '5. 填空题括号里的手写答案是学生作答，绝对不要识别；只保留印刷体的空括号（　），不要把整数手写答案套成分数（如把 30 写成 30/1）。\n' +
      '6. 不要包含红笔/铅笔的手写批改、手写答案、分数得分、页眉页脚（学校/班级/第X页）。\n' +
      '7. 看不清的字用 □ 代替，不要猜测。\n' +
      '现在开始转录：',

    runVisionOCR: function () {
      var self = this;
      if (!this.currentImage) { this.toast('请先选择照片'); return; }

      var consented = localStorage.getItem(VISION_CONSENT_STORAGE) === '1';
      if (!consented) {
        var ok = confirm('视觉大模型识别说明\n\n· 题目照片将经安全服务上传，由视觉模型识别分数、公式等版式，识别率远高于传统 OCR\n· 网页不保存照片副本，第三方会短暂处理该图片用于识别\n· 使用服务端配置的视觉模型，免费模型不产生费用，无需你填写任何 Key\n\n是否同意并继续？');
        if (!ok) return;
        localStorage.setItem(VISION_CONSENT_STORAGE, '1');
      }

      var btn = document.getElementById('vision-btn');
      var status = document.getElementById('ocr-status');
      var confEl = document.getElementById('ocr-conf');
      var review = document.getElementById('ocr-review');
      btn.disabled = true; review.classList.add('hidden'); confEl.textContent = '';
      status.textContent = '视觉模型识别中（约 3-8 秒）…';

      var model = (document.getElementById('vision-model') || {}).value || VISION_MODELS[0];
      var payload = {
        model: model,
        messages: [{ role: 'user', content: [
          { type: 'text', text: self.VISION_PROMPT },
          { type: 'image_url', image_url: { url: this.currentImage } }
        ]}],
        max_tokens: 1500,
        temperature: 0
      };

      var kb = this.currentImageKB || Math.round(this.currentImage.length * 0.75 / 1024);
      status.textContent = '视觉模型识别中（图片 ' + kb + ' KB，约 3-8 秒）…';

      // 发送请求：简单请求(text/plain + 口令放 body，无预检)优先；403 时回退旧版 header 方式。
      function send(pl) {
        var simplePayload = Object.assign({}, pl, { accessToken: VISION_PROXY_TOKEN, token: VISION_PROXY_TOKEN });
        return fetch(VISION_ENDPOINT, {
          method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(simplePayload)
        })
        .then(function (r) {
          if (r.status === 403) {
            return fetch(VISION_ENDPOINT, {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Access-Token': VISION_PROXY_TOKEN }, body: JSON.stringify(pl)
            });
          }
          return r;
        });
      }

      var fetchChain = send(payload).then(function (r) {
        return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || d.error || ('HTTP ' + r.status)); return d; });
      })
      // 网络层失败（疑似 body 过大）：把图片降档重压缩后再试一次（680px/0.5），仍走同一通道。
      .catch(function (err1) {
        var m = String(err1 && err1.message || err1);
        if (!/Load failed|Failed to fetch|network|NetworkError/i.test(m) || !self._pickedImg) throw err1;
        status.textContent = '首次请求失败，正在降低图片体积重试…';
        return new Promise(function (resolve, reject) {
          try {
            self.compressToLimit(self._pickedImg, 180, function (data2, kb2) {
              var pl2 = JSON.parse(JSON.stringify(payload));
              pl2.messages[0].content[1].image_url.url = data2;
              status.textContent = '视觉模型识别中（已降档至 ' + kb2 + ' KB 重试）…';
              send(pl2).then(function (r) {
                r.json().then(function (d) { if (!r.ok) reject(new Error(d.message || d.error || ('HTTP ' + r.status))); else resolve(d); });
              }).catch(reject);
            });
          } catch (e2) { reject(err1); }
        });
      })
      .then(function (d) {
        var content = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content || '';
        var html = String(content).trim();
        // 清理模型可能的 markdown 代码块围栏
        html = html.replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/, '').trim();
        if (!html) { status.textContent = '视觉模型未返回内容'; self.toast('未识别到内容'); return; }
        // 清洗后填入题干（扩展白名单支持 .frac 分数结构）
        var safe = sanitizeVisionHtml(html);
        self.fillQuestionRawHtml(safe);
        document.getElementById('ocr-result').value = richHtmlToText(safe);
        review.classList.remove('hidden');
        confEl.innerHTML = '<b style="color:var(--green)">视觉识别完成 · 已填入题干</b>';
        status.textContent = '识别完成，题干已按 HTML 富文本呈现（分数为上下结构）';
        self.toast('视觉识别完成');
        try {
          var q = document.getElementById('f-question');
          q.scrollIntoView({ behavior: 'smooth', block: 'center' });
          q.classList.add('ocr-flash');
          setTimeout(function () { q.classList.remove('ocr-flash'); }, 1200);
        } catch (e) {}
      })
      .catch(function (err) {
        var msg = String(err && err.message || err);
        var friendly;
        if (/Failed to fetch|NetworkError|Load failed|fetch failed|network/i.test(msg)) {
          friendly = '无法连接识别服务，请检查网络后重试';
        } else if (/401|403|unauthor|forbidden/i.test(msg)) {
          friendly = '服务暂不可用（访问被拒绝），请稍后重试';
        } else if (/404|not found/i.test(msg)) {
          friendly = '识别服务地址异常，请联系管理员';
        } else {
          friendly = msg.slice(0, 120);
        }
        // 页面内暴露真实错误摘要，便于微信内截图精准定位
        var detail = msg.slice(0, 60);
        var show = friendly + '〔' + detail + '〕';
        status.textContent = '视觉识别失败：' + show;
        if (confEl) confEl.innerHTML = '<b style="color:#e74c3c">识别失败：' + show + '</b>';
        self.toast('识别失败：' + show);
        console.error('[视觉识别] 完整错误：', err);
      })
      .then(function () { btn.disabled = false; });
    },

    // 网络自检：在页面内逐项探测，输出微信 WebView 的真实失败环节，便于一次截图定位。
    diagnoseVision: function () {
      var status = document.getElementById('ocr-status');
      var box = document.getElementById('diag-result');
      var lines = [];
      function log(s) { lines.push(s); if (status) status.textContent = '自检中… ' + s; }
      function finish() {
        var text = '【网络自检】\n' + lines.join('\n');
        if (box) { box.textContent = text; box.classList.remove('hidden'); }
        if (status) status.textContent = '自检完成，结果见下方红框';
        console.log(text);
      }
      var pingBody = JSON.stringify({ model: VISION_MODELS[0], messages: [{ role: 'user', content: 'ping' }], max_tokens: 5 });
      var pingWithToken = JSON.stringify({ model: VISION_MODELS[0], messages: [{ role: 'user', content: 'ping' }], max_tokens: 5, accessToken: VISION_PROXY_TOKEN, token: VISION_PROXY_TOKEN });
      log('开始…');
      // ① 域名可达性（GET 405 为正常）
      fetch(VISION_ENDPOINT, { method: 'GET' })
        .then(function (r) { log('① 域名可达：HTTP ' + r.status + (r.status === 405 ? '（正常）' : '')); })
        .catch(function (e) { log('① 域名不可达：' + String(e && e.message || e)); })
        // ② 简单请求 + 口令放请求体（text/plain，无自定义头，无预检）——新版视觉识别走的路径
        .then(function () {
          return fetch(VISION_ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: pingWithToken })
            .then(function (r) { log('② 简单请求+口令：HTTP ' + r.status + (r.ok ? '（云函数已升级，可用）' : '（云函数待升级，需部署新版）')); })
            .catch(function (e) { log('② 简单请求失败：' + String(e && e.message || e)); });
        })
        // ③ 旧通道对照：带自定义头触发预检（微信内预期失败，仅作对比）
        .then(function () {
          return fetch(VISION_ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Access-Token': VISION_PROXY_TOKEN }, body: pingBody })
            .then(function (r) { log('③ 旧通道(预检)：HTTP ' + r.status); })
            .catch(function (e) { log('③ 旧通道(预检)失败：' + String(e && e.message || e) + '（已知微信限制）'); });
        })
        .then(finish)
        .catch(function (e) { log('自检中断：' + String(e && e.message || e)); finish(); });
    },

    // 直接把 HTML 写入题干（用于视觉模型已结构化的输出）
    fillQuestionRawHtml: function (html) {
      var el = document.getElementById('f-question');
      if (el) el.innerHTML = html;
    },

    /* ---------- 按错因推荐类似题 ---------- */
    // 仅推荐与当前错题同一学科的题目（不夹杂其他学科）：学科不同直接不计分，直接过滤。
    // 同学科内加权：同错因 4 分、同知识点 2 分、同难度 1 分；按得分降序取前若干。
    simScore: function (src, q) {
      var s = 0;
      // 学科硬约束：仅同学科，避免夹杂其他学科
      if (src.subject && q.subject && src.subject !== q.subject) return 0;
      if (src.errorType && q.errorType === src.errorType) s += 4;
      var srcKp = (src.knowledgePoints || []).map(function (x) { return String(x).trim(); }).filter(Boolean);
      var qKp = (q.knowledgePoints || []).map(function (x) { return String(x).trim(); }).filter(Boolean);
      qKp.forEach(function (k) { if (srcKp.some(function (a) { return a && (k.indexOf(a) >= 0 || a.indexOf(k) >= 0); })) s += 2; });
      if (src.difficulty && q.difficulty === src.difficulty) s += 1;
      return s;
    },
    showSimilar: function (id) {
      var self = this;
      var src = Store.get(id);
      if (!src) { this.toast('错题不存在'); return; }
      this.similarSourceId = id;
      var mask = document.getElementById('similar-mask');
      var modal = document.getElementById('similar-modal');
      var area = document.getElementById('similar-area');
      var title = document.getElementById('similar-title');
      if (!mask || !modal || !area) return;
      var showList = function () {
        var items = self.bankItems || [];
        var scored = items.map(function (q, idx) { return { q: q, idx: idx, s: self.simScore(src, q) }; })
          .filter(function (r) { return r.s > 0; })
          .sort(function (a, b) { return b.s - a.s; })
          .slice(0, 8);
        title.textContent = '按错因推荐类似题';
        var meta = '<div class="sim-meta">当前错题：'+esc(src.errorType||'未标注错因')+' · '+esc(src.subject||'未分类')+
          (src.knowledgePoints&&src.knowledgePoints.length ? ' · '+esc(src.knowledgePoints.slice(0,3).join('、')) : '')+'</div>';
        if (!scored.length) {
          area.innerHTML = meta + '<div class="state"><div class="big">◇</div><h3>题库暂无匹配题目</h3><p>可直接收录本题，后续题库扩充后再查看推荐</p></div>';
        } else {
          var html = meta + '<div class="sim-note">仅推荐当前学科题目，依据错因、知识点与难度匹配，共 '+scored.length+' 道；点击可加入本机错题库。</div>';
          html += scored.map(function (r) {
            var q = r.q;
            return '<div class="sim-card">'+
              '<div class="sim-head"><span class="badge b-subject">'+esc(q.subject||'未分类')+'</span>'+
              '<span class="badge b-error">'+esc(q.errorType||'例题')+'</span>'+
              '<span class="sim-score">匹配 '+r.s+'</span></div>'+
              '<div class="qtext">'+esc(q.questionText||'')+'</div>'+
              '<div class="tags">'+esc((q.knowledgePoints||[]).join(' · '))+'</div>'+
              '<button class="btn btn-ghost btn-block" style="margin-top:8px" onclick="App.addSimilar('+r.idx+')">＋ 加入错题库</button>'+
            '</div>';
          }).join('');
          area.innerHTML = html;
        }
        mask.classList.remove('hidden'); modal.classList.remove('hidden');
      };
      if (!this.bankItems || !this.bankItems.length) {
        // 题库未加载时先加载，成功与否都展示（无题库则提示）
        area.innerHTML = '<div class="state"><div class="big">◌</div><h3>正在匹配题库…</h3></div>';
        mask.classList.remove('hidden'); modal.classList.remove('hidden');
        var originLoad = this.loadBank;
        // loadBank 内部会 renderBank，此处只需等待其完成后重绘推荐
        var self2 = this;
        var wait = setInterval(function () {
          if (self2.bankItems && self2.bankItems.length) { clearInterval(wait); showList(); }
          else if (document.getElementById('bank-area') && document.getElementById('bank-area').innerHTML.indexOf('题库加载失败') >= 0) { clearInterval(wait); showList(); }
        }, 200);
        setTimeout(function () { clearInterval(wait); showList(); }, 4000);
        originLoad.call(this);
      } else {
        showList();
      }
    },
    closeSimilar: function () {
      document.getElementById('similar-mask').classList.add('hidden');
      document.getElementById('similar-modal').classList.add('hidden');
    },
    addSimilar: function (idx) {
      this.addBankItem(idx);
      this.toast('已加入本机错题库，可继续查看其他推荐');
    },

    /* ---------- 导出为图片 / PDF 保存本机 ---------- */
    openExport: function (id) {
      this.exportId = id || '';
      var mask = document.getElementById('export-mask');
      var modal = document.getElementById('export-modal');
      var scope = document.getElementById('export-scope');
      if (scope) scope.textContent = id ? '范围：当前这道错题' : '范围：全部错题';
      if (mask && modal) { mask.classList.remove('hidden'); modal.classList.remove('hidden'); }
    },
    closeExport: function () {
      document.getElementById('export-mask').classList.add('hidden');
      document.getElementById('export-modal').classList.add('hidden');
    },
    exportSelected: function (format) {
      var self = this;
      var list = this.exportId ? [Store.get(this.exportId)].filter(Boolean) : Store.list();
      if (!list.length) { this.toast('暂无可导出的错题'); return; }
      this.closeExport();
      this.toast('正在生成'+(format==='pdf'?'PDF':'图片')+'，请稍候…');
      var stage = document.getElementById('export-stage');
      if (!stage) { this.toast('导出组件不可用'); return; }
      stage.innerHTML = this.buildExportDoc(list);
      // 让浏览器完成布局后再截图
      setTimeout(function () {
        if (typeof html2canvas !== 'function') { self.toast('导出组件未加载，请检查网络'); stage.innerHTML=''; return; }
        html2canvas(stage, {
          backgroundColor:'#ffffff', scale:2, useCORS:true, logging:false,
          onclone: function (doc) {
            var n = doc.getElementById('export-stage');
            if (n) { n.style.left = '0px'; n.style.top = '0px'; n.style.zIndex = '9999'; }
          }
        })
          .then(function (canvas) {
            var stamp = new Date().toISOString().slice(0,10);
            if (format === 'png') {
              var link = document.createElement('a');
              link.download = '错题_'+(self.exportId?'单题':'合集')+'_'+stamp+'.png';
              link.href = canvas.toDataURL('image/png');
              document.body.appendChild(link); link.click(); document.body.removeChild(link);
              self.toast('图片已保存到本机下载目录');
            } else {
              self.canvasToPDF(canvas, '错题_'+(self.exportId?'单题':'合集')+'_'+stamp+'.pdf');
              self.toast('PDF 已保存到本机下载目录');
            }
            stage.innerHTML='';
          })
          .catch(function (err) { self.toast('导出失败：'+String(err&&err.message||err).slice(0,30)); stage.innerHTML=''; console.error(err); });
      }, 300);
    },
    buildExportDoc: function (items) {
      var dateStr = new Date().toLocaleDateString('zh-CN');
      var rows = items.map(function (it, i) {
        var qHtml = it.questionHtml ? sanitizeVisionHtml(it.questionHtml) : esc(it.questionText || '（见照片）');
        var img = it.imagePath ? '<img class="ex-img" src="'+it.imagePath+'">' : '';
        var ans = it.correctAnswer ? '<div class="ex-ans"><b>正确答案 / 解析：</b>'+esc(it.correctAnswer)+'</div>' : '';
        var wrong = it.myAnswer ? '<div class="ex-wrong"><b>我的错答：</b>'+esc(it.myAnswer)+'</div>' : '';
        var kp = (it.knowledgePoints||[]).length ? '<div class="ex-kp">知识点：'+esc(it.knowledgePoints.join('、'))+'</div>' : '';
        return '<div class="ex-item">'+
          '<div class="ex-head"><span class="ex-no">第 '+(i+1)+' 题</span>'+
            '<span class="ex-tag">'+esc(it.subject||'未分类')+'</span>'+
            '<span class="ex-tag">错因：'+esc(it.errorType||'未标注')+'</span>'+
            '<span class="ex-tag">难度：'+esc(it.difficulty||'未标注')+'</span></div>'+
          '<div class="ex-q">'+qHtml+'</div>'+img+wrong+ans+kp+
        '</div>';
      }).join('');
      return '<div class="ex-doc"><div class="ex-title">错题集</div>'+
        '<div class="ex-sub">共 '+items.length+' 题 · 生成日期 '+dateStr+' · 初中生错题工作台</div>'+
        rows+'</div>';
    },
    canvasToPDF: function (canvas, filename) {
      var JsPDF = (window.jspdf && window.jspdf.jsPDF) || window.jsPDF;
      if (!JsPDF) { this.toast('PDF 组件未加载'); return; }
      var pdf = new JsPDF({ orientation:'portrait', unit:'pt', format:'a4' });
      var pageW = pdf.internal.pageSize.getWidth();
      var pageH = pdf.internal.pageSize.getHeight();
      var margin = 24;
      var drawW = pageW - margin * 2;
      var scale = drawW / canvas.width;
      var sliceH = Math.floor((pageH - margin * 2) / scale); // 每页对应的源图像素高
      var y = 0, first = true;
      while (y < canvas.height) {
        var h = Math.min(sliceH, canvas.height - y);
        var tmp = document.createElement('canvas');
        tmp.width = canvas.width; tmp.height = h;
        var ctx = tmp.getContext('2d');
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, tmp.width, tmp.height);
        ctx.drawImage(canvas, 0, y, canvas.width, h, 0, 0, canvas.width, h);
        if (!first) pdf.addPage();
        pdf.addImage(tmp.toDataURL('image/png'), 'PNG', margin, margin, drawW, h * scale);
        first = false; y += h;
      }
      pdf.save(filename);
    },

    /* ---------- 公共题库（GitHub 只读 JSON，不含学生数据） ---------- */
    loadBank: function () {
      var self = this;
      this.bankItems = [];
      var area = document.getElementById('bank-area');
      if (!area) return;
      area.innerHTML = '<div class="state"><div class="big">◌</div><h3>正在加载公共题库…</h3></div>';
      fetch(BANK_URL + '?t=' + Date.now())
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (data) {
          self.bankItems = Array.isArray(data.questions) ? data.questions : (Array.isArray(data) ? data : []);
          self.renderBank();
        })
        .catch(function (err) {
          area.innerHTML = '<div class="state"><div class="big">☁</div><h3>题库加载失败</h3><p>请检查网络后重试</p>' +
            '<button class="btn btn-ghost" style="margin-top:14px" onclick="App.loadBank()">重新加载</button></div>';
        });
    },

    renderBank: function () {
      var area = document.getElementById('bank-area');
      if (!area) return;
      var subject = (document.getElementById('bank-subject') || {}).value || '';
      var list = [];
      for (var i = 0; i < this.bankItems.length; i++) {
        if (!subject || this.bankItems[i].subject === subject) list.push({ idx: i, q: this.bankItems[i] });
      }
      if (!list.length) {
        area.innerHTML = '<div class="state"><div class="big">◌</div><h3>暂无题目</h3><p>换个学科试试</p></div>';
        return;
      }
      var html = '<div class="bank-note">公共题库为只读示例，可一键加入本机错题库；不含任何学生个人信息。</div>';
      html += list.map(function (row) {
        var q = row.q;
        return '<div class="card bank-card">'+
          '<div class="card-head"><span class="badge b-subject">'+esc(q.subject||'未分类')+'</span>'+
          '<span class="badge b-error">'+esc(q.errorType||'例题')+'</span></div>'+
          '<div class="card-body"><div class="card-text"><div class="qtext">'+esc(q.questionText||'')+'</div>'+
          '<div class="tags">'+esc((q.knowledgePoints||[]).join(' · '))+'</div></div></div>'+
          '<button class="btn btn-ghost btn-block" style="margin-top:10px" onclick="App.addBankItem('+row.idx+')">＋ 加入我的错题本</button>'+
        '</div>';
      }).join('');
      area.innerHTML = html;
    },

    addBankItem: function (idx) {
      var q = this.bankItems[idx];
      if (!q) return;
      Store.create({
        imagePath: '', questionText: q.questionText || '', questionHtml: esc(q.questionText || ''),
        subject: q.subject || '数学',
        grade: q.grade || '初一', errorType: q.errorType || '概念不清', difficulty: q.difficulty || '基础',
        myAnswer: '', correctAnswer: q.correctAnswer || '', knowledgePoints: q.knowledgePoints || [],
        source: q.source || '公共题库', mastery: 'unmastered', reviewCount: 0
      });
      this.toast('已加入本机错题库');
    },

    /* ---------- 统计 ---------- */
    renderStats: function () {
      var items = Store.list();
      var area = document.getElementById('stats-area');
      if (items.length===0) {
        area.innerHTML = '<div class="state"><div class="big">▦</div><h3>暂无统计数据</h3><p>先录入几道错题，这里会自动生成分析</p></div>';
        return;
      }
      var total = items.length;
      var dist = function (field, order) {
        var c = {};
        items.forEach(function(it){ var k=it[field]||'未标注'; c[k]=(c[k]||0)+1; });
        return Object.keys(c).map(function(k){
          return {label:k, count:c[k], pct:Math.round(c[k]*100/total)};
        }).sort(function(a,b){return b.count-a.count;});
      };
      var bars = function (rows, color) {
        return rows.map(function(r){
          var w = r.pct<6 && r.count>0 ? 6 : r.pct;
          return '<div class="bar-row"><span class="bar-label">'+esc(r.label)+'</span>'+
            '<div class="bar-track"><div class="bar-fill" style="width:'+w+'%;background:'+color+'"></div></div>'+
            '<span class="bar-val">'+r.count+' · '+r.pct+'%</span></div>';
        }).join('');
      };
      // 掌握进度
      var mKeys = ['unmastered','reviewing','mastered'];
      var mRows = mKeys.map(function(k){
        var n = items.filter(function(it){return (it.mastery||'unmastered')===k;}).length;
        return {label:MASTERY[k], count:n, pct:Math.round(n*100/total)};
      });
      // 高频知识点
      var kc = {};
      items.forEach(function(it){ (it.knowledgePoints||[]).forEach(function(p){ kc[p]=(kc[p]||0)+1; }); });
      var kRows = Object.keys(kc).map(function(k){return {k:k,n:kc[k]};}).sort(function(a,b){return b.n-a.n;}).slice(0,5);
      var topErr = dist('errorType')[0];
      var insight = topErr ? '最常出现的错因是「'+topErr.label+'」，共 '+topErr.count+' 道，建议优先针对性复习。' : '';

      var html = '<div class="insight"><div class="lb">学情提示</div><div class="tx">'+esc(insight)+'</div>'+
        '<div style="font-size:12px;opacity:.85;margin-top:10px">已收录 '+total+' 道错题</div></div>';
      html += '<div class="stat-card"><h4>按难度分布</h4>'+bars(dist('difficulty'),'var(--blue)')+'</div>';
      html += '<div class="stat-card"><h4>按错因分布</h4>'+bars(dist('errorType'),'#fa8c16')+'</div>';
      html += '<div class="stat-card"><h4>掌握进度</h4>'+bars(mRows,'#52c41a')+'</div>';
      if (kRows.length) {
        html += '<div class="stat-card"><h4>高频知识点 Top 5</h4>'+
          kRows.map(function(r){return '<span class="tag">'+esc(r.k)+' ×'+r.n+'</span>';}).join('')+'</div>';
      }
      area.innerHTML = html;
    },

    /* ---------- 组卷重练 ---------- */
    renderReview: function () {
      var self = this;
      var area = document.getElementById('review-area');

      if (this.quizQueue.length > 0) {
        if (this.quizIndex >= this.quizQueue.length) {
          area.innerHTML = '<div class="state"><div class="big">✓</div><h3>本轮重练完成</h3>'+
            '<p>已掌握 '+this.quizResult.mastered+' 道 · 待巩固 '+this.quizResult.again+' 道</p>'+
            '<button class="btn btn-primary" style="margin-top:18px" onclick="App.quitQuiz()">返回组卷</button></div>';
          return;
        }
        var q = this.quizQueue[this.quizIndex];
        var img = q.imagePath ? '<img src="'+q.imagePath+'">' : '';
        var html = '<div class="progress"><span>第 '+(this.quizIndex+1)+' / '+this.quizQueue.length+' 题</span>'+
          '<a href="#" onclick="App.quitQuiz();return false" style="color:var(--hint)">退出</a></div>';
        var qHtml = q.questionHtml ? sanitizeRichHtml(q.questionHtml) : esc(q.questionText||'');
        if (!qHtml) qHtml = '<span style="color:var(--hint)">（见题目照片）</span>';
        html += '<div class="practice-q"><div class="card-head">'+
          '<span class="badge b-subject">'+esc(q.subject||'未分类')+'</span>'+
          '<span class="badge b-error">错因：'+esc(q.errorType||'未标注')+'</span>'+
          '<span class="badge b-error">难度：'+esc(q.difficulty||'未标注')+'</span></div>'+img+
          '<div class="q-label">题干</div><div class="q-value">'+qHtml+'</div>'+
          '<div class="q-label">我当时的错答</div><div class="q-value q-wrong">'+esc(q.myAnswer||'（未填写）')+'</div>'+
          (q.source?'<div class="q-label">来源</div><div class="q-value" style="font-size:12px;color:var(--hint)">'+esc(q.source)+'</div>':'')+
          '</div>';
        if (this.quizShowAnswer) {
          html += '<div class="answer"><div class="q-label" style="color:var(--green);margin-top:0">正确答案 / 解析</div>'+
            '<div class="q-value">'+esc(q.correctAnswer||'（未填写，可返回编辑补充）')+'</div></div>'+
            '<div class="judge"><button class="btn btn-danger" onclick="App.markQuiz(\'reviewing\')">再巩固</button>'+
            '<button class="btn btn-primary" onclick="App.markQuiz(\'mastered\')">已掌握</button></div>';
        } else {
          html += '<button class="btn btn-ghost btn-block" onclick="App.revealAnswer()">显示答案</button>';
        }
        area.innerHTML = html;
        return;
      }

      // 配置态
      var pool = Store.list().filter(function(it){ return (it.mastery||'unmastered')!=='mastered'; });
      var subjOpts = ['<option value="">全部学科</option>'].concat(SUBJECTS.map(function(s){return '<option>'+s+'</option>';})).join('');
      var errOpts = ['<option value="">全部错因</option>'].concat(ERROR_TYPES.map(function(s){return '<option>'+s+'</option>';})).join('');
      if (pool.length===0) {
        area.innerHTML = '<div class="state"><div class="big">✎</div><h3>暂无待练错题</h3><p>先去录入错题，已掌握的不进入重练</p></div>';
        return;
      }
      area.innerHTML = '<div class="card">'+
        '<div class="field"><label>按学科筛选</label><select id="q-subject">'+subjOpts+'</select></div>'+
        '<div class="field"><label>按错因筛选</label><select id="q-error">'+errOpts+'</select></div>'+
        '<div style="font-size:13px;color:var(--muted);margin:4px 0 16px">待练错题：<b style="color:var(--blue)">'+pool.length+'</b> 道（已掌握的不进入重练）</div>'+
        '<button class="btn btn-primary btn-block" onclick="App.startQuiz()">开始重练</button></div>';
    },

    startQuiz: function () {
      var s = (document.getElementById('q-subject')||{}).value || '';
      var e = (document.getElementById('q-error')||{}).value || '';
      this.quizQueue = Store.list().filter(function(it){
        if ((it.mastery||'unmastered')==='mastered') return false;
        if (s && it.subject!==s) return false;
        if (e && it.errorType!==e) return false;
        return true;
      });
      if (!this.quizQueue.length) { this.toast('该范围内没有待练错题'); return; }
      this.quizIndex = 0; this.quizShowAnswer = false; this.quizResult = {mastered:0,again:0};
      this.renderReview();
    },

    revealAnswer: function () { this.quizShowAnswer = true; this.renderReview(); },

    markQuiz: function (mastery) {
      var q = this.quizQueue[this.quizIndex];
      Store.update(q.id, { mastery: mastery, reviewCount: (q.reviewCount||0)+1, lastReviewAt: Date.now() });
      this.quizResult[mastery==='mastered'?'mastered':'again'] += 1;
      this.quizIndex += 1; this.quizShowAnswer = false;
      this.renderReview();
    },

    quitQuiz: function () { this.quizQueue=[]; this.renderReview(); },

    /* ---------- 导入导出 ---------- */
    openSync: function () {
      document.getElementById('sync-mask').classList.remove('hidden');
      document.getElementById('sync-modal').classList.remove('hidden');
    },
    closeSync: function () {
      document.getElementById('sync-mask').classList.add('hidden');
      document.getElementById('sync-modal').classList.add('hidden');
    },
    exportJSON: function () {
      var data = JSON.stringify({ app:'cuoti-web', version:1, exportedAt:new Date().toISOString(), items:Store.list() }, null, 2);
      var blob = new Blob([data], {type:'application/json'});
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = '错题本备份_'+new Date().toISOString().slice(0,10)+'.json';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function(){URL.revokeObjectURL(url);},1000);
      this.toast('已导出备份文件');
    },
    importJSON: function (event) {
      var file = event.target.files[0]; if (!file) return;
      var self = this;
      var reader = new FileReader();
      reader.onload = function (e) {
        try {
          var obj = JSON.parse(e.target.result);
          var incoming = Array.isArray(obj.items) ? obj.items : (Array.isArray(obj)?obj:null);
          if (!incoming) { self.toast('文件格式不正确'); return; }
          var mode = confirm('点「确定」合并导入（保留现有）；点「取消」覆盖全部现有错题。');
          if (mode) {
            var merged = Store.list();
            incoming.forEach(function(it){
              if (!merged.some(function(x){return String(x.id)===String(it.id);})) merged.push(it);
            });
            Store.replaceAll(merged);
          } else {
            Store.replaceAll(incoming);
          }
          self.closeSync(); self.renderList();
          self.toast('已导入 '+incoming.length+' 道错题');
        } catch (err) { self.toast('导入失败：文件格式错误'); }
      };
      reader.readAsText(file);
      event.target.value = '';
    },

    /* ---------- 启动 ---------- */
    loadFromQuery: function () {
      var params = new URLSearchParams(location.search);
      var editId = params.get('edit');
      if (editId) { this.edit(editId); }
    }
  };

  window.App = App;
  document.addEventListener('DOMContentLoaded', function(){ App.init(); });
})();

function esc(s) {
  return String(s==null?'':s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
  });
}

/* 富文本 HTML 白名单清洗：只保留安全排版标签，剥离 script、事件属性、javascript 协议。
   题干由本人在本机录入，但仍做清洗，避免粘贴网页时带入危险脚本。 */
function sanitizeRichHtml(html) {
  var s = String(html == null ? '' : html);
  // 移除整个危险块
  s = s.replace(/<(script|style|iframe|object|embed|link|meta)[^>]*>[\s\S]*?<\/\1>/gi, '')
       .replace(/<script[^>]*\/?>/gi, '');
  // 移除所有 on* 事件属性、javascript: 协议、srcdoc
  s = s.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
       .replace(/\s(srcdoc|href)\s*=\s*(["']?)\s*javascript:[\s\S]*?\2/gi, '')
       .replace(/javascript:/gi, '');
  // 移除 pt 之类无关属性，收敛 img 到仅 data:image（题目照片以 dataURL 存）
  s = s.replace(/<img([^>]*)>/gi, function (m, attrs) {
    var srcM = /\bsrc\s*=\s*(["'])(data:image\/[^"']+)\1/i.exec(attrs) || /\bsrc\s*=\s*(["'])(https?:\/\/[^"']+)\1/i.exec(attrs);
    if (!srcM) return '';
    var altM = /\balt\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    return '<img src="' + srcM[2] + '"' + (altM ? ' alt="' + altM[2] + '"' : '') + '>';
  });
  // 标签白名单：保留常见排版标签，剥掉其余标签但保留其文字
  var allow = /^<\/?(b|strong|i|em|u|s|sub|sup|br|div|p|span|ul|ol|li|blockquote|font|img)(\s[^>]*)?\/?>$/i;
  s = s.replace(/<[^>]+>/g, function (tag) {
    if (allow.test(tag)) {
      // 对保留标签，收敛 style 只留颜色/字体粗细相关，去掉 position/url 等
      return tag.replace(/\sstyle\s*=\s*(["'])([^"']*)\1/ig, function (sm, q, css) {
        var safeCss = css.split(';').filter(function (rule) {
          return /^\s*(color|background-color|font-weight|font-style|text-decoration|font-size)\s*:/i.test(rule) && !/url\(|expression|position/i.test(rule);
        }).join(';');
        return safeCss ? ' style="' + safeCss + '"' : '';
      }).replace(/\scolor\s*=\s*(["']?)[^"'\s>]+\1/ig, '');
    }
    return '';
  });
  return s.trim();
}

/* 视觉模型输出清洗：在通用白名单基础上，保留 span 的 class（frac/n/d）与分数结构 */
function sanitizeVisionHtml(html) {
  var s = sanitizeRichHtml(html);
  // sanitizeRichHtml 会保留 <span> 标签但可能清理 style；这里确保分数三件套的 class 存在
  // 由于通用清洗已保留 span 及其属性，通常无需额外处理；做一次兜底规范化
  s = s.replace(/<span\s+class=["']frac["']\s*>/gi, '<span class="frac">')
       .replace(/<span\s+class=["']n["']\s*>/gi, '<span class="n">')
       .replace(/<span\s+class=["']d["']\s*>/gi, '<span class="d">');
  // 视觉模型常把填空里的手写整数答案误套成分数（如 30/1、2/1）。
  // 初中题干分母为 1 的分数极罕见，统一规整为普通数字，避免题干出现 "30/1"。
  s = s.replace(/<span class="frac">\s*<span class="n">([^<]+)<\/span>\s*<span class="d">1<\/span>\s*<\/span>/g, '$1');
  return s;
}

/* 富文本 HTML → 纯文本（保留换行与块分隔），用于搜索与摘要 */
function richHtmlToText(html) {
  var s = String(html == null ? '' : html);
  s = s.replace(/<br\s*\/?>/gi, '\n')
       .replace(/<\/(div|p|li|blockquote|ul|ol)>/gi, '\n')
       .replace(/<[^>]+>/g, '')
       .replace(/&nbsp;/gi, ' ')
       .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&')
       .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'");
  return s;
}
