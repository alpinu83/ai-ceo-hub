// CEO 결재 정책 (v3 1단계, 12/2 대표님 결정): 대표님 결재는 4종만
//  1) 돈: 비용 > 0, 결제·송금·구매·계약 체결·광고비 집행
//  2) 대외 게시·발송: 공개 게시(블로그·SNS 등), 외부인에게 메일·메시지 발송, 예약·주문 확정
//  3) 방향·범위 변경: 관문 결재(stage_gate), 시스템 개선 제안
//  4) 코드 병합: it_pr_merge, dev_design
// 그 외(분석·보고서·체크리스트·시안 확인)는 결재 없이 프로젝트 정기 보고로 묶음.
// 게시 업무라도 프로젝트 지시로 게시가 이미 승인된 경우(예: 블로그 운영 프로젝트의 매일 게시)는 글마다 결재하지 않음.
import { isNaverBlogPublishTask } from '../lead-engine.js';

export const CEO_APPROVAL_KINDS = new Set(['stage_gate', 'it_pr_merge', 'dev_design', 'system_improvement']);

// v3 2단계: 팀장(AI)이 업무를 만들 때 정하는 구조화 필드. 있으면 키워드 정규식보다 우선
export const TASK_CATEGORIES = ['research', 'analysis', 'content', 'publish', 'code', 'ops', 'external_send', 'payment', 'opinion'];
export const NEEDS_CEO_VALUES = ['none', 'money', 'external', 'direction', 'code'];
const hasCategory = (task) => TASK_CATEGORIES.includes(task?.category);
const hasNeedsCeo = (task) => NEEDS_CEO_VALUES.includes(task?.needsCeo);

const MONEY_RE = /(결제|송금|구매|입금|계약\s*(체결|확정|서명)|광고비\s*(집행|결제)|유료\s*(가입|결제|구독|전환))/;
const EXTERNAL_SEND_RE = /((이메일|메일|문자|DM|메시지|제안서|공문)[^\n]{0,12}(발송|보내|전송))|대외\s*발송|(예약|주문)\s*확정|(식당|호텔|숙소|항공|병원|미용실|레스토랑)[^\n]{0,10}예약/;
const PUBLISH_RE = /(블로그|티스토리|브런치|유튜브|쇼츠|인스타그램|인스타|페이스북|스레드|트위터|카페|커뮤니티|구글\s*비즈니스)[^\n]{0,20}(발행|게시|업로드|포스팅|공개\s*전환)/;

/** 외부 공개 게시(발행·업로드) 업무인지 — 게시 담당(Meta Muse)에게 바로 보내는 기준 */
export function isPublishTask(task = {}) {
  if (task?.publish === true || task?.category === 'publish') return true;
  // 팀장이 다른 종류로 분류했으면 키워드로 뒤집지 않음
  if (hasCategory(task) || task?.publish === false) return false;
  if (isNaverBlogPublishTask(task)) return true;
  const title = String(task?.title || '');
  if (/(검수|검증|분석|측정|점검|오류|대기열|버그|원인|원고\s*(작성|초안)|기획|조사|보고서|팀장\s*취합)/.test(title)) return false;
  return PUBLISH_RE.test(title);
}

/** 프로젝트 지시·결정으로 게시가 이미 승인된 프로젝트인지 (블로그·채널 운영 프로젝트) */
export function missionPreapprovesPublishing(mission) {
  if (!mission) return false;
  if (mission.publishPreapproved === true) return true;
  if (mission.publishPreapproved === false) return false;
  const t = `${mission.title || ''}\n${mission.directive || ''}`;
  return /(블로그|채널)[^\n]{0,40}운영/.test(t) && /(게시|발행)/.test(t);
}

/**
 * 대표님 결재가 필요한지 (결재를 만드는 곳은 이 함수를 거침)
 * @returns {{ raise: boolean, reason: string }} reason: money | external | publish_preapproved | <kind> | none
 */
export function shouldRaiseCeoApproval({ task = null, mission = null, kind = '' } = {}) {
  if (kind && CEO_APPROVAL_KINDS.has(kind)) return { raise: true, reason: kind };
  if (kind === 'deliverable_review') return { raise: false, reason: 'deliverable_review' };
  if (!task) return { raise: false, reason: 'none' };
  if ((Number(task.estimatedCostKRW) || 0) > 0) return { raise: true, reason: 'money' };
  if (['money', 'external', 'direction', 'code'].includes(task.approvalKind)) return { raise: true, reason: task.approvalKind };
  // 봇이 실제 앱 실행(예약·결제 등) 전에 명시적으로 결재를 요청한 경우
  if (task.ceoApprovalRequested === true) return { raise: true, reason: 'requested' };
  // 쇼츠 자동 운영 대본 점검 미통과 → 대외 업로드 전 확인
  if (task.shorts) return { raise: true, reason: 'external' };
  // 팀장이 정한 구조화 필드가 있으면 그대로 따름 (키워드 추정 안 함)
  if (hasNeedsCeo(task) || hasCategory(task)) {
    const publish = isPublishTask(task);
    if (publish) return missionPreapprovesPublishing(mission) ? { raise: false, reason: 'publish_preapproved' } : { raise: true, reason: 'external' };
    if (task.category === 'payment') return { raise: true, reason: 'money' };
    if (task.category === 'external_send') return { raise: true, reason: 'external' };
    if (hasNeedsCeo(task) && task.needsCeo !== 'none') return { raise: true, reason: task.needsCeo };
    return { raise: false, reason: 'none' };
  }
  const title = String(task.title || '');
  if (MONEY_RE.test(title)) return { raise: true, reason: 'money' };
  if (isPublishTask(task)) return missionPreapprovesPublishing(mission) ? { raise: false, reason: 'publish_preapproved' } : { raise: true, reason: 'external' };
  if (EXTERNAL_SEND_RE.test(title)) return { raise: true, reason: 'external' };
  return { raise: false, reason: 'none' };
}
