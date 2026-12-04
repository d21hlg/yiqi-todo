-- ============================================================================
-- 一起ToDo · Supabase Schema4（v3.13：群组互动 + 修改记录/上线批量通知）
-- 在 Supabase Dashboard → SQL Editor 执行一次（幂等）
-- 前提：已执行 schema1/2/3（含 is_group_owner / is_active_member 函数）
-- =============================================
create table if not exists public.group_interactions (
  id          uuid primary key,
  todo_id     uuid not null references public.todos(id) on delete cascade,
  group_id    text not null,
  likes       jsonb not null default '[]',
  comments    jsonb not null default '[]',
  updated_at  bigint not null default (floor(extract(epoch from now()) * 1000)),
  unique (todo_id, group_id)
);
create table if not exists public.todo_edit_records (
  id             uuid primary key,
  todo_id        uuid not null,
  group_id       text not null default '',
  owner_id       uuid not null,
  editor_id      uuid not null,
  edited_at      bigint not null,
  change_summary text not null default '',
  notified       jsonb not null default '[]',
  created_at     bigint not null default (floor(extract(epoch from now()) * 1000))
);
alter table public.group_interactions enable row level security;
alter table public.todo_edit_records enable row level security;

drop policy if exists gi_select on public.group_interactions;
create policy gi_select on public.group_interactions for select using (public.is_active_member(group_id) or public.is_group_owner(group_id));
drop policy if exists gi_write on public.group_interactions;
create policy gi_write on public.group_interactions for insert with check (public.is_active_member(group_id) or public.is_group_owner(group_id));
drop policy if exists gi_update on public.group_interactions;
create policy gi_update on public.group_interactions for update using (public.is_active_member(group_id) or public.is_group_owner(group_id)) with check (public.is_active_member(group_id) or public.is_group_owner(group_id));

drop policy if exists rec_select on public.todo_edit_records;
create policy rec_select on public.todo_edit_records for select using (owner_id = auth.uid() or editor_id = auth.uid() or public.is_active_member(group_id));
drop policy if exists rec_insert on public.todo_edit_records;
create policy rec_insert on public.todo_edit_records for insert with check (editor_id = auth.uid());
drop policy if exists rec_update on public.todo_edit_records;
create policy rec_update on public.todo_edit_records for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());

grant select, insert, update, delete on public.group_interactions to authenticated;
grant select, insert, update, delete on public.todo_edit_records to authenticated;
-- ============================================================================
