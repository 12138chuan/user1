/* 胃安 / Weisafety — 本地病历 OCR：识别 → 可编辑汇总 → 确认后填入个人资料 */
(function () {
  'use strict';
  const WA = window.WA;
  const L = WA.L, esc = WA.esc, icon = WA.icon;

  let tesseractPromise = null;
  let workerPromise = null;
  let activeJob = null;

  const FIELDS = [
    ['symptoms', L('主要症状（会填入档案）', 'Main symptoms (fills your file)'), 2],
    ['diagnosis', L('诊断 / 慢病（会填入档案）', 'Diagnosis / conditions (fills your file)'), 2],
    ['meds', L('正在用的药（会填入档案）', 'Medicines (fills your file)'), 3],
    ['allergies', L('过敏（会填入档案）', 'Allergies (fills your file)'), 2]
  ];
  const SUMMARY_LABELS = {
    symptoms: L('主要症状', 'Main symptoms'),
    diagnosis: L('诊断 / 慢病', 'Diagnosis / conditions'),
    meds: L('用药', 'Medicines'),
    allergies: L('过敏', 'Allergies')
  };
  const MEDICAL_TERMS = [
    '慢性胃炎', '非萎缩性胃炎', '慢性非萎缩性胃炎', '萎缩性胃炎', '糜烂性胃炎',
    '胃溃疡', '十二指肠溃疡', '胃食管反流', '胃食管反流病', '反流性食管炎',
    '幽门螺杆菌', '幽门螺杆菌阳性', '胃息肉', '胆汁反流', '功能性消化不良',
    '肠易激综合征', '高血压', '糖尿病', '冠心病', '心律失常', '房颤',
    '脑卒中', '哮喘', '慢阻肺', '慢性肝病', '肝硬化', '慢性肾病',
    '胆结石', '胆囊炎', '胰腺炎', '肝炎',
    '奥美拉唑', '雷贝拉唑', '泮托拉唑', '兰索拉唑', '埃索美拉唑', '艾司奥美拉唑',
    '铝碳酸镁', '硫糖铝', '枸橼酸铋钾', '胶体果胶铋', '阿莫西林', '克拉霉素',
    '甲硝唑', '四环素', '呋喃唑酮', '阿司匹林', '氯吡格雷', '替格瑞洛',
    '阿托伐他汀', '瑞舒伐他汀', '辛伐他汀', '美托洛尔', '比索洛尔', '硝酸甘油',
    '单硝酸异山梨酯', '华法林', '利伐沙班', '达比加群', '胺碘酮', '二甲双胍',
    '胰岛素', '达格列净', '恩格列净', '司美格鲁肽', '利拉鲁肽', '格列美脲',
    '格列齐特', '布洛芬', '双氯芬酸', '塞来昔布', '泼尼松', '甲泼尼龙',
    '熊去氧胆酸', '乳果糖'
  ];
  const OCR_FIXES = [
    [/高皿压/g, '高血压'], [/糖尿痛/g, '糖尿病'], [/冠心痛/g, '冠心病'],
    [/胃溃扬/g, '胃溃疡'], [/胃溃癌/g, '胃溃疡'], [/慢性胃淡/g, '慢性胃炎'],
    [/奥美拉[哗只啦]/g, '奥美拉唑'], [/雷贝拉[哗只]/g, '雷贝拉唑'],
    [/泮托拉[哗只]/g, '泮托拉唑'], [/兰索拉[哗只]/g, '兰索拉唑'],
    [/阿司匹[林另]/g, '阿司匹林'], [/阿莫西[林另]/g, '阿莫西林'],
    [/二甲双[胍瓜]/g, '二甲双胍'], [/幽门螺杆[菌茵]/g, '幽门螺杆菌']
  ];

  function assetUrl(path) {
    try { return new URL(path, document.baseURI).href; } catch (err) { return path; }
  }

  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (tesseractPromise) return tesseractPromise;
    tesseractPromise = new Promise(function (resolve, reject) {
      const script = document.createElement('script');
      script.src = assetUrl('assets/vendor/tesseract/tesseract.min.js');
      script.async = true;
      script.onload = function () {
        if (window.Tesseract) resolve(window.Tesseract);
        else reject(new Error('Tesseract unavailable'));
      };
      script.onerror = function () { reject(new Error('Could not load Tesseract')); };
      document.head.appendChild(script);
    }).catch(function (err) {
      tesseractPromise = null;
      throw err;
    });
    return tesseractPromise;
  }

  function statusLabel(status) {
    const map = {
      'loading tesseract core': L('正在加载识别引擎', 'Loading OCR engine'),
      'initializing tesseract': L('正在初始化识别引擎', 'Initialising OCR'),
      'loading language traineddata': L('正在加载中英文模型', 'Loading Chinese + English models'),
      'recognizing text': L('正在识别病历文字', 'Reading the report text')
    };
    return map[status] || L('正在识别…', 'Working…');
  }

  function updateProgress(message) {
    if (!activeJob) return;
    const box = document.getElementById('ocr-progress');
    if (!box) return;
    const bar = document.getElementById('ocr-progress-bar');
    const text = document.getElementById('ocr-progress-text');
    const value = message && typeof message.progress === 'number'
      ? Math.max(0, Math.min(1, message.progress))
      : 0;
    if (bar) bar.style.width = Math.round(value * 100) + '%';
    if (text) {
      text.textContent = statusLabel(message && message.status) +
        (value > 0 ? ' ' + Math.round(value * 100) + '%' : '');
    }
  }

  function getWorker() {
    if (workerPromise) return workerPromise;
    workerPromise = loadTesseract().then(function (Tesseract) {
      return Tesseract.createWorker('chi_sim+eng', 1, {
        workerPath: assetUrl('assets/vendor/tesseract/worker.min.js'),
        corePath: assetUrl('assets/vendor/tesseract/'),
        langPath: assetUrl('assets/vendor/tesseract/lang/'),
        gzip: true,
        logger: function (message) { updateProgress(message); }
      }).then(function (worker) {
        return worker.setParameters({
          tessedit_pageseg_mode: '3',
          preserve_interword_spaces: '1',
          user_defined_dpi: '300'
        }).then(function () { return worker; });
      });
    }).catch(function (err) {
      workerPromise = null;
      throw err;
    });
    return workerPromise;
  }

  function normalizeText(text) {
    return String(text || '')
      .replace(/\r/g, '\n')
      .replace(/[\u00a0\u3000]/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function cleanLine(line) {
    return String(line || '')
      .replace(/^[•·\-—\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function uniqueLines(lines) {
    const seen = {};
    const out = [];
    (lines || []).forEach(function (line) {
      const value = String(line || '').trim();
      if (!value || seen[value]) return;
      seen[value] = true;
      out.push(value);
    });
    return out;
  }

  function splitParts(text) {
    return String(text || '')
      .split(/[；;\n]/)
      .map(function (part) { return part.trim(); })
      .filter(Boolean);
  }

  function fuzzyCorrectLine(line) {
    const protectedMask = new Array(line.length).fill(false);
    MEDICAL_TERMS.forEach(function (term) {
      let index = line.indexOf(term);
      while (index !== -1) {
        for (let i = index; i < index + term.length; i++) protectedMask[i] = true;
        index = line.indexOf(term, index + 1);
      }
    });

    let result = line;
    const terms = MEDICAL_TERMS.slice().sort(function (a, b) { return b.length - a.length; });
    terms.forEach(function (term) {
      if (term.length < 4) return;
      for (let i = 0; i + term.length <= result.length; i++) {
        if (result.slice(i, i + term.length) === term) continue;
        if (result[i] !== term[0]) continue;
        let diff = 0;
        let blocked = false;
        for (let j = 0; j < term.length; j++) {
          if (protectedMask[i + j]) { blocked = true; break; }
          if (result[i + j] !== term[j]) diff++;
          if (diff > 1) break;
        }
        if (blocked || diff !== 1) continue;
        result = result.slice(0, i) + term + result.slice(i + term.length);
        for (let k = i; k < i + term.length; k++) protectedMask[k] = true;
      }
    });
    return result;
  }

  function correctMedicalTerms(text) {
    let value = String(text || '');
    OCR_FIXES.forEach(function (pair) { value = value.replace(pair[0], pair[1]); });
    return value.split('\n').map(fuzzyCorrectLine).join('\n');
  }

  function labelValue(lines, labelPattern) {
    const re = new RegExp('^\\s*(?:' + labelPattern + ')\\s*[:：]?\\s*(.*)$');
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(re);
      if (!match) continue;
      let value = (match[1] || '').trim();
      if (!value && i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!/^(?:主诉|现病史|症状|诊断|初步诊断|检查|检查项目|检查结果|检验|胃镜|肠镜|CT|B超|超声|病理|用药|处方|药物|治疗|过敏|过敏史|既往史|慢病史|病史|建议|医生建议|处理|处理意见|医嘱|随访|复查)\s*[:：]?/.test(next)) {
          value = next.trim();
        }
      }
      if (value) return value;
    }
    return '';
  }

  function parseReport(text) {
    const raw = normalizeText(text);
    const lines = raw.split('\n').map(cleanLine).filter(Boolean);
    const summary = { symptoms: '', diagnosis: '', meds: '', allergies: '' };

    let complaint = labelValue(lines, '主诉|现病史|症状|不适');
    let diagnosis = labelValue(lines, '初步诊断|胃镜诊断|病理诊断|检查结论|诊断|结论|印象');
    let meds = labelValue(lines, '用药|处方|药物|治疗');
    let allergies = labelValue(lines, '过敏史|过敏');
    const history = labelValue(lines, '既往史|慢病史|病史');
    const tests = labelValue(lines, '检查项目|检查结果|胃镜|肠镜|CT|B超|超声|检验|病理|检查');

    if (!diagnosis) {
      const diagnosisLines = lines.filter(function (line) {
        return /(慢性胃炎|胃炎|胃溃疡|消化性溃疡|胃食管反流|反流性食管炎|幽门螺杆菌|H\.?P\s*[:：]?\s*阳性|糜烂|息肉|功能性消化不良|肠易激综合征|胆囊炎|胆结石|高血压|糖尿病|冠心病|心绞痛|心律失常|房颤|脑卒中|中风|哮喘|慢阻肺|慢性肝病|肝炎|肝硬化|慢性肾病|肾病)/i.test(line) &&
          !/^\s*(?:用药|处方|药物|治疗|建议|处理|医嘱|随访|复查)/.test(line);
      });
      diagnosis = uniqueLines(diagnosisLines).slice(0, 4).join('；');
    }

    if (!meds) {
      const medicineLines = lines.filter(function (line) {
        return /(mg|毫克|ml|毫升|片|粒|胶囊|颗粒|口服|每日|一日|每次|bid|tid|qd|qn|奥美拉|雷贝拉|泮托拉|阿司匹林|布洛芬|二甲双胍|胰岛素)/i.test(line) &&
          !/^\s*(?:医院|姓名|性别|年龄|科室|日期|主诉|诊断|检查)/.test(line);
      });
      meds = uniqueLines(medicineLines).slice(0, 6).join('\n');
    }

    if (!allergies) {
      const allergyLines = lines.filter(function (line) { return /过敏/.test(line); });
      allergies = uniqueLines(allergyLines).slice(0, 2).join('；');
    }

    if (!complaint) {
      const complaintLines = lines.filter(function (line) {
        return /(上腹|腹痛|腹胀|反酸|烧心|恶心|呕吐|嗳气|打嗝|早饱|胀满|食欲|腹泻|便秘|黑便)/.test(line) &&
          !/^\s*(?:诊断|初步诊断|用药|处方|药物|治疗|过敏|过敏史|建议|处理|医嘱)/.test(line);
      });
      complaint = uniqueLines(complaintLines).slice(0, 3).join('；');
    }

    const diagnosisParts = [];
    if (history) diagnosisParts.push.apply(diagnosisParts, splitParts(history));
    if (diagnosis) diagnosisParts.push.apply(diagnosisParts, splitParts(diagnosis));
    if (tests) {
      splitParts(tests).forEach(function (segment) {
        if (/(慢性胃炎|胃炎|胃溃疡|消化性溃疡|幽门螺杆菌|H\.?P\s*[:：]?\s*阳性|反流|息肉|糜烂|胆囊|结石|高血压|糖尿病|冠心病|心律失常|脑卒中|哮喘|慢阻肺|肝病|肝炎|肝硬化|肾病)/i.test(segment)) {
          diagnosisParts.push(segment);
        }
      });
    }

    summary.symptoms = complaint;
    summary.diagnosis = uniqueLines(diagnosisParts).join('；');
    summary.meds = meds;
    summary.allergies = allergies;
    return summary;
  }

  function fieldHtml(key, label, rows, value) {
    return '<div class="ocr-field">' +
      '<label for="ocr-field-' + key + '">' + label + '</label>' +
      '<textarea id="ocr-field-' + key + '" class="input textarea" rows="' + rows + '" data-ocr-field="' + key + '">' + esc(value || '') + '</textarea>' +
    '</div>';
  }

  function renderSummary(job) {
    if (!activeJob || activeJob !== job) return;
    const title = document.getElementById('modal-title');
    if (title) title.textContent = L('识别结果 · 请核对', 'Recognised — please check');
    const root = document.getElementById('ocr-modal');
    if (!root) return;

    const summary = job.summary || parseReport('');
    const hasFields = FIELDS.some(function (field) { return String(summary[field[0]] || '').trim(); });
    const errorBlock = job.error
      ? '<div class="ocr-warning">' + L('本机识别没有成功。你可以在下面手动填写，或换一张更清晰的照片再试。', 'On-device OCR did not succeed. You can fill the fields below manually, or try a clearer photo.') + '</div>'
      : (!job.raw
        ? '<div class="ocr-warning">' + L('没有识别到文字。请换一张更清晰、文字占满画面的照片，或直接在下面手动填写。', 'No text was recognised. Try a clearer photo with the text filling the frame, or fill the fields manually below.') + '</div>'
        : (!hasFields
          ? '<div class="ocr-warning">' + L('识别到了文字，但没有自动整理出字段。请直接在下面手动填写。', 'Text was recognised, but no fields could be extracted automatically. Fill the fields manually below.') + '</div>'
          : ''));

    const fields = FIELDS.map(function (field) {
      return fieldHtml(field[0], field[1], field[2], summary[field[0]]);
    }).join('');

    root.innerHTML =
      '<img class="ocr-photo" src="' + (job.sourceData || job.record.data) + '" alt="' + esc(job.record.name || L('病历照片', 'Record photo')) + '">' +
      errorBlock +
      '<p class="micro-note">' + L('请先核对下面的识别结果；所有文字都可以修改。', 'Please check the text below first; every field can be edited.') + '</p>' +
      '<div class="ocr-summary">' + fields + '</div>' +
      '<div class="ocr-question"><strong>' + L('是否自动填入个人资料？', 'Fill this into your profile?') + '</strong><p>' + L('确认后会更新主要症状、慢病、用药、过敏和病历摘要。上面的内容都可以先改；也可以暂不填入，照片仍会保留。', 'Confirming will update symptoms, conditions, medicines, allergies and the record summary. You can edit everything above first, or skip — the photo is still kept.') + '</p></div>' +
      '<div class="ocr-actions">' +
        '<button type="button" class="btn btn-primary btn-small" data-ocr-apply>' + icon('check') + L('确认并填入个人资料', 'Confirm and fill my profile') + '</button>' +
        '<button type="button" class="btn btn-ghost btn-small" data-ocr-skip>' + L('暂不填入', 'Not now') + '</button>' +
      '</div>' +
      '<p class="micro-note">' + L('识别可能认错字。它是从照片里提取资料，不是诊断；请以医生和原始报告为准。', 'OCR can misread characters. It extracts facts from the photo; it is not a diagnosis. The doctor and the original report come first.') + '</p>';
  }

  function openOcrRecord(record, sourceData) {
    if (!record || !record.data) {
      WA.toast(L('这张病历照片无法读取。', 'This record photo cannot be read.'), 'warn');
      return;
    }
    const job = {
      record: record,
      sourceData: sourceData || record.data,
      id: 'ocr-' + Date.now() + '-' + Math.random(),
      raw: '',
      summary: null,
      error: null
    };
    activeJob = job;

    const body = '<div class="ocr-modal" id="ocr-modal">' +
      '<img class="ocr-photo" src="' + job.sourceData + '" alt="' + esc(record.name || L('病历照片', 'Record photo')) + '">' +
      '<div class="ocr-progress" id="ocr-progress" aria-live="polite">' +
        '<div class="ocr-progress-bar"><span id="ocr-progress-bar"></span></div>' +
        '<p id="ocr-progress-text">' + L('正在准备识别…', 'Preparing OCR…') + '</p>' +
      '</div>' +
      '<p class="micro-note">' + L('识别在本机完成，照片不会上传。首次识别需要加载中英文模型。', 'Recognition runs on this device; the photo is not uploaded. The first run loads the Chinese + English models.') + '</p>' +
    '</div>';

    WA.openModal({
      title: L('正在识别病历…', 'Reading the report…'),
      kicker: 'OCR',
      body: body,
      wide: true,
      kind: 'ocr',
      dismissible: true,
      onClose: function () { if (activeJob === job) activeJob = null; }
    });

    getWorker().then(function (worker) {
      if (activeJob !== job) return null;
      return worker.recognize(job.sourceData);
    }).then(function (result) {
      if (!result || activeJob !== job) return;
      job.raw = correctMedicalTerms((result.data && result.data.text) || '');
      job.summary = parseReport(job.raw);
      renderSummary(job);
    }).catch(function (err) {
      if (activeJob !== job) return;
      job.error = err;
      job.raw = '';
      job.summary = parseReport('');
      renderSummary(job);
    });
  }

  function readSummaryFromDom() {
    const out = {};
    FIELDS.forEach(function (field) {
      const el = document.querySelector('[data-ocr-field="' + field[0] + '"]');
      out[field[0]] = el ? el.value.trim() : '';
    });
    return out;
  }

  function appendUnique(existing, addition) {
    existing = String(existing || '').trim();
    addition = String(addition || '').trim();
    if (!addition) return existing;
    if (!existing) return addition;
    if (existing.indexOf(addition) !== -1) return existing;
    return existing + '\n' + addition;
  }

  function isNegated(text, index) {
    const before = text.slice(Math.max(0, index - 10), index);
    return /(无|没有|否认|未见|未发现|未服用|未用|未使用|停用)/.test(before);
  }

  function hasPositiveMatch(source, re) {
    if (!re.global) {
      const single = re.exec(source);
      return !!single && !isNegated(source, single.index);
    }
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source))) {
      if (!isNegated(source, match.index)) return true;
    }
    return false;
  }

  function mapConditions(text) {
    const source = String(text || '');
    const rules = [
      ['hypertension', /高血压/g],
      ['diabetes', /糖尿病/g],
      ['coronary', /(冠心病|心绞痛|冠状动脉)/g],
      ['arrhythmia', /(心律失常|房颤|心房颤动)/g],
      ['stroke', /(脑卒中|中风|脑梗)/g],
      ['asthma', /(哮喘|慢阻肺|慢性阻塞性肺)/g],
      ['liver', /(慢性肝病|肝炎|肝硬化|脂肪肝)/g],
      ['kidney', /(慢性肾病|肾功能不全|肾病)/g],
      ['gastritis', /(慢性胃炎|胃炎|胃溃疡|消化性溃疡|幽门螺杆菌|H\.?P\s*[:：]?\s*阳性)/gi],
      ['gallstone', /(胆结石|胆囊炎|胆囊结石)/g]
    ];
    const found = [];
    rules.forEach(function (rule) {
      if (hasPositiveMatch(source, rule[1]) && found.indexOf(rule[0]) === -1) found.push(rule[0]);
    });
    return found;
  }

  function mapSymptoms(text) {
    const source = String(text || '');
    const rules = [
      ['reflux', /(反酸|烧心|胃灼热|反流)/g],
      ['belch', /(嗳气|打嗝)/g],
      ['shoulder', /(肩背|肩痛|后背|放射痛)/g],
      ['bloating', /(胀|腹胀|胀满|膨隆)/g],
      ['fullness', /(早饱|早饱感)/g],
      ['nausea', /(恶心|呕吐)/g]
    ];
    const found = [];
    rules.forEach(function (rule) {
      if (hasPositiveMatch(source, rule[1]) && found.indexOf(rule[0]) === -1) found.push(rule[0]);
    });
    return found;
  }

  function mapMeds(text) {
    const source = String(text || '');
    const rules = [
      ['ppi', /(奥美拉|雷贝拉|泮托拉|兰索拉|埃索美拉|艾司奥美拉|抑酸药|质子泵)/gi],
      ['antacid', /(铝碳酸镁|硫糖铝|枸橼酸铋钾|胶体果胶铋|胃黏膜保护|抗酸药)/gi],
      ['hp', /(阿莫西林|克拉霉素|甲硝唑|四环素|呋喃唑酮|根除)/gi],
      ['aspirin', /(阿司匹林|aspirin)/gi],
      ['clopidogrel', /(氯吡格雷|替格瑞洛)/gi],
      ['statin', /(阿托伐他汀|瑞舒伐他汀|辛伐他汀|他汀)/gi],
      ['beta', /(美托洛尔|比索洛尔|洛尔)/gi],
      ['nitrate', /(硝酸甘油|单硝酸异山梨酯|硝酸酯)/gi],
      ['anticoag', /(华法林|利伐沙班|达比加群|抗凝)/gi],
      ['amiodarone', /胺碘酮/gi],
      ['metformin', /二甲双胍/gi],
      ['insulin', /胰岛素/gi],
      ['sglt2', /(达格列净|恩格列净|列净)/gi],
      ['glp1', /(司美格鲁肽|利拉鲁肽|GLP-1)/gi],
      ['sulfonylurea', /(格列美脲|格列齐特|格列)/gi],
      ['nsaid', /(布洛芬|双氯芬酸|塞来昔布|止痛药|萘普生)/gi],
      ['steroid', /(泼尼松|甲泼尼龙|激素)/gi],
      ['supplement', /(保健品|维生素|钙片)/gi],
      ['weightloss', /(减肥药|代餐)/gi],
      ['tcm', /(中药|中成药)/gi],
      ['udca', /(熊去氧胆酸)/gi],
      ['lactulose', /乳果糖/gi],
      ['antiviral', /抗病毒/gi]
    ];
    const found = [];
    rules.forEach(function (rule) {
      if (hasPositiveMatch(source, rule[1]) && found.indexOf(rule[0]) === -1) found.push(rule[0]);
    });
    return found;
  }

  function unmatchedMeds(text) {
    const source = String(text || '');
    const whole = source.trim();
    if (!whole) return '';
    const known = [
      /奥美拉|雷贝拉|泮托拉|兰索拉|埃索美拉|艾司奥美拉|抑酸药|质子泵/,
      /铝碳酸镁|硫糖铝|枸橼酸铋钾|胶体果胶铋|胃黏膜保护|抗酸药/,
      /阿莫西林|克拉霉素|甲硝唑|四环素|呋喃唑酮|根除/,
      /阿司匹林|aspirin/i, /氯吡格雷|替格瑞洛/, /阿托伐他汀|瑞舒伐他汀|辛伐他汀|他汀/,
      /美托洛尔|比索洛尔|洛尔/, /硝酸甘油|单硝酸异山梨酯|硝酸酯/,
      /华法林|利伐沙班|达比加群|抗凝/, /胺碘酮/, /二甲双胍/, /胰岛素/,
      /达格列净|恩格列净|列净/, /司美格鲁肽|利拉鲁肽|GLP-1/, /格列美脲|格列齐特|格列/,
      /布洛芬|双氯芬酸|塞来昔布|止痛药|萘普生/, /泼尼松|甲泼尼龙|激素/,
      /保健品|维生素|钙片/, /减肥药|代餐/, /中药|中成药/, /熊去氧胆酸/, /乳果糖/, /抗病毒/
    ];
    const segments = whole.split(/[\n;；]/).map(function (x) { return x.trim(); }).filter(Boolean);
    const unmatched = [];
    segments.forEach(function (segment) {
      const hit = known.some(function (re) { return re.test(segment); });
      if (!hit) unmatched.push(segment);
    });
    return unmatched.join('\n');
  }

  function noAllergyText(text) {
    const value = String(text || '').trim();
    if (!value) return false;
    if (/[，,；;]/.test(value)) return false;
    return /^(?:无|没有|否认|未见|未发现|未查见|未|阴性|-)/.test(value);
  }

  function formatSummary(summary) {
    const parts = [];
    FIELDS.forEach(function (field) {
      const value = String(summary && summary[field[0]] || '').trim();
      if (value) parts.push(SUMMARY_LABELS[field[0]] + '：' + value);
    });
    return parts.join('\n');
  }

  function applySummary(summary) {
    const profile = WA.state.profile;
    const conditionIds = mapConditions(summary.diagnosis);
    if (conditionIds.length) {
      const current = (profile.conditions || []).filter(function (x) { return x !== 'none' && x !== 'unsure'; });
      profile.conditions = Array.from(new Set(current.concat(conditionIds)));
    }

    const symptomText = String(summary.symptoms || '').trim();
    if (symptomText) {
      const symptomIds = mapSymptoms(symptomText);
      if (symptomIds.length) {
        const currentSymptoms = (profile.symptoms || []).filter(function (x) { return x !== 'none' && x !== 'unsure'; });
        profile.symptoms = Array.from(new Set(currentSymptoms.concat(symptomIds)));
      } else if (/^(?:无|没有|都没有|否认|未见)/.test(symptomText)) {
        profile.symptoms = ['none'];
      }
    }

    const medicineIds = mapMeds(summary.meds);
    if (medicineIds.length) {
      profile.meds = Array.from(new Set((profile.meds || []).concat(medicineIds)));
    }
    if (String(summary.meds || '').trim()) profile.medsAnswered = true;

    const extraMeds = unmatchedMeds(summary.meds);
    if (extraMeds) profile.medsOther = appendUnique(profile.medsOther, extraMeds);

    const allergyText = String(summary.allergies || '').trim();
    if (allergyText) {
      if (noAllergyText(allergyText)) {
        profile.noAllergies = true;
        profile.unsureAllergies = false;
      } else {
        profile.allergies = appendUnique(profile.allergies, allergyText);
        profile.noAllergies = false;
        profile.unsureAllergies = false;
      }
    }

    profile.notes = formatSummary(summary);
    WA.save();
    return summary;
  }

  function applyCurrent() {
    if (!activeJob) return;
    const job = activeJob;
    const summary = readSummaryFromDom();
    job.record.ocr = {
      at: Date.now(),
      summary: summary,
      applied: true
    };
    applySummary(summary);
    const y = window.scrollY;
    WA.closeModal();
    WA.renderScreen();
    requestAnimationFrame(function () { window.scrollTo(0, y); });
    WA.toast(L('识别结果已填入个人资料，请核对主要症状、慢病、用药、过敏和病历摘要；这些都可以继续修改。', 'Report results filled into your profile. Please check symptoms, conditions, medicines, allergies and the summary — all can be edited.'), 'success', 5000);
  }

  function skipCurrent() {
    if (activeJob) {
      activeJob.record.ocr = {
        at: Date.now(),
        summary: readSummaryFromDom(),
        applied: false
      };
      WA.save();
    }
    WA.closeModal();
    WA.toast(L('已保留照片，没有写入个人资料。', 'Photo kept; nothing was written to your profile.'), 'success');
  }

  WA.openOcrRecord = openOcrRecord;
  WA.ocrParseReport = parseReport;
  WA.ocrFormatSummary = formatSummary;
  WA.ocrApplySummary = applySummary;
  WA.ocrCorrectText = correctMedicalTerms;

  document.addEventListener('click', function (event) {
    const applyButton = event.target.closest('[data-ocr-apply]');
    if (applyButton) {
      event.preventDefault();
      applyCurrent();
      return;
    }
    const skipButton = event.target.closest('[data-ocr-skip]');
    if (skipButton) {
      event.preventDefault();
      skipCurrent();
    }
  });
}());
