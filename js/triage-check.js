/* =========================================================
   病例库交叉核对（患者端后端提供）
   ---------------------------------------------------------
   规则引擎算完结果后，把症状摘要发给患者端后端 /api/triage/check：
     · 后端用《病例集.docx》导入的病例做相似度匹配
     · 再用危险信号关键词兜底
   只有“往上调”才生效（green → amber → red），不会把高风险降成低风险。
   后端不可用时静默跳过，不影响原有流程。
   ========================================================= */
(function () {
  'use strict';

  var WA = window.WA;
  var rank = { green: 0, amber: 1, red: 2 };

  WA.triageCheck = function (result) {
    if (!result || !window.fetch || window.WA_PEER_MODE) return Promise.resolve(result);
    var state = WA.state || {};
    var parts = [
      (state.mild && state.mild.description) || '',
      (result.reasons || []).join(' '),
      (result.condition && (result.condition.name && result.condition.name.zh)) || '',
      (result.keywords || []).join(' ')
    ];
    var mild = (state.mild && state.mild.answers) || {};
    var mod = (state.moderate && state.moderate.answers) || {};
    var severity = mild.severity != null ? mild.severity : mod.severity;
    var payload = JSON.stringify({
      text: parts.join(' '),
      urgency: result.urgency || 'green',
      /* 结构化信号：比纯文本更可靠，后端会一起加权 */
      signals: {
        age: (state.profile && state.profile.age) || null,
        severity: severity == null ? null : severity,
        night_pain: mild.nightPain === 'yes' || mod.nightPain === 'yes',
        stool: mild.stool || mod.stool || '',
        duration: mild.duration || mod.duration || '',
        weight_loss: !!(result.flags && result.flags.weightLoss)
      }
    });

    var send = function (url) {
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      }).then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.json();
      });
    };
    // 页面由患者端后端托管时同源就够；放在 GitHub Pages 上时退回问诊服务地址
    var remote = (window.WA_LIVE && window.WA_LIVE.apiUrl)
      ? window.WA_LIVE.apiUrl('/api/triage/check')
      : null;
    return send('/api/triage/check')
      .catch(function () { return remote ? send(remote) : Promise.reject(new Error('offline')); })
      .then(function (j) {
      if (j && j.escalated && j.suggested && rank[j.suggested] > rank[result.urgency]) {
        result.ruleUrgency = result.urgency;
        result.urgency = j.suggested;
        result.caseChecked = true;
        result.caseReasons = j.reasons || [];
        result.caseMatched = j.matched || [];
        if (Array.isArray(result.reasons)) {
          (j.reasons || []).forEach(function (x) {
            if (result.reasons.indexOf(x) < 0) result.reasons.push(x);
          });
        }
        if (WA.toast) {
          WA.toast(
            j.suggested === 'red'
              ? WA.L('对照病例库后，风险等级上调为「需要立即处理」。', 'Case-library check raised this to urgent.')
              : WA.L('对照病例库后，风险等级上调为「建议尽快就医」。', 'Case-library check raised this to see a doctor soon.'),
            'warn', 4200
          );
        }
      }
      return result;
    }).catch(function () { return result; });
  };
})();
