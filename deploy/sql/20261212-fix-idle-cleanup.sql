-- 修复：清理空号排除 Apple 登录用户 / 有订阅权益的付费用户
-- 缺陷背景：cron 每天 04:00 把仅用 Apple 登录、无纪念页的用户当空号删 yg_identities，
-- 但 yg_apple_links 残留 → 用户能登录却在名录消失。2026-12-04 误删 xiyue qin、12-11 误删 Nobu Chu。
-- 部署：sudo -u postgres psql yongan -f deploy/sql/20261212-fix-idle-cleanup.sql
CREATE OR REPLACE FUNCTION public.yg_idle_cleanup(p_dryrun boolean DEFAULT true, p_by text DEFAULT 'system'::text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_now bigint := public._yg_staff_now();
  v_candidates jsonb;
  v_del text[] := '{}';
  v_removed int := 0;
BEGIN
  SELECT coalesce(array_agg(i.uid), '{}') INTO v_del
  FROM public.yg_identities i
  WHERE (v_now - coalesce(i.created_at,0)) >= 7::bigint * 86400 * 1000
    AND NOT public._yg_idle_pubrel(i.uid)
    AND NOT public._yg_idle_expressed(i.uid)
    AND coalesce(i.clear_defer_until, 0) <= v_now
    AND NOT EXISTS (SELECT 1 FROM public.yg_apple_links a WHERE a.uid = i.uid)
    AND NOT EXISTS (SELECT 1 FROM public.yg_app_entitlements e WHERE e.uid = i.uid);
  v_candidates := (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'uid', i.uid, 'name', i.name, 'phone', i.phone,
      'age_days', ((v_now - coalesce(i.created_at,0)) / 86400000.0)::numeric(10,1)
    ) ORDER BY i.created_at), '[]'::jsonb)
    FROM public.yg_identities i WHERE i.uid = ANY(v_del));
  IF p_dryrun OR coalesce(array_length(v_del,1),0) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'dryrun', p_dryrun,
      'count', coalesce(array_length(v_del,1),0), 'removed', 0, 'candidates', v_candidates);
  END IF;
  DELETE FROM public.yg_id_sessions WHERE uid = ANY(v_del);
  DELETE FROM public.yg_page_grants g WHERE g.uid = ANY(v_del)
    AND NOT EXISTS (SELECT 1 FROM public.yg_docs d WHERE d.mid=g.mid AND coalesce(d.data->>'status','')='published');
  DELETE FROM public.yg_family f WHERE f.uid = ANY(v_del)
    AND NOT EXISTS (SELECT 1 FROM public.yg_docs d WHERE d.mid=f.mid AND coalesce(d.data->>'status','')='published');
  DELETE FROM public.yg_apple_links a WHERE a.uid = ANY(v_del);
  DELETE FROM public.yg_identities WHERE uid = ANY(v_del);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  INSERT INTO public.yg_ops(id, data, at)
  VALUES ('idleclean|' || v_now::text || '|' || coalesce(p_by,'system'),
    jsonb_build_object('mid','', 'act','清理注册空号', 'by', p_by,
      'removed', v_removed, 'uids', to_jsonb(v_del), 'candidates', v_candidates), v_now)
  ON CONFLICT (id) DO NOTHING;
  RETURN jsonb_build_object('ok', true, 'dryrun', false,
    'count', coalesce(array_length(v_del,1),0), 'removed', v_removed, 'candidates', v_candidates);
END;
$function$;

-- 数据恢复：补回被误删的 Apple 用户档案（一次性；已执行）
-- INSERT INTO yg_identities(uid,name,created_at,updated_at,clear_defer_until)
-- SELECT l.uid,l.full_name,l.created_at,l.updated_at,(extract(epoch from now())::bigint+90*86400)*1000
-- FROM yg_apple_links l LEFT JOIN yg_identities i ON i.uid=l.uid WHERE i.uid IS NULL;
