// 命令幂等账本（0.18.0，PR3 可靠性与恢复）。
//
// 为什么需要它：宿主的内部桥请求现在都带一个可选的 `commandId`。同一条命令在
// 「TCP 发出去了但回执丢了」「宿主换通道重发」「模型/上层重试同一个 id」这些情况下
// 可能到达桥两次。**一次点击不能变成两下**，所以桥必须记住每个 id 的原回执：
//   · 第一次：正常执行，把回执（含截图的 JPEG 字节）记进有界 LRU；
//   · 同一个 id 再来：直接回原回执（附 `cached:true`），绝不执行第二次；
//   · 该 id 被取消过：回取消终态，重试不能复活旧动作。
//
// **有界**是硬要求：命令 id 由宿主生成、数量无上限，账本不能跟着涨。超过容量按 LRU
// 淘汰最久没被用到的那个；被淘汰后同一个 id 再次到达会**重新执行**（这是有意的：
// 账本只覆盖「近期重试」，不是永久去重；宿主不会隔很久再重发同一个 id）。
//
// 纯逻辑、不碰文件/网络：自测（--selftest-command-id）直接 new 一个小容量实例验淘汰。
// 必须保持 csc v4.0.30319 / C# 5 兼容（不用字符串插值、表达式体成员、nameof）。
using System;
using System.Collections.Generic;
using System.Threading;

    internal sealed class CommandLedger
    {
        /** 一条缓存的回执。Jpeg 只在回执带截图时为非 null（字节留在内存里，命中时重新落盘） */
        internal sealed class CachedReply
        {
            internal readonly string RespJson;
            internal readonly byte[] Jpeg;

            internal CachedReply(string respJson, byte[] jpeg)
            {
                RespJson = respJson;
                Jpeg = jpeg;
            }
        }

        private sealed class Node
        {
            internal string Id;
            internal CachedReply Reply;
        }

        private readonly int _capacity;
        private readonly long _jpegByteLimit;
        private readonly object _gate = new object();
        // MRU 在链表头：命中 / 新写入都移到头部；淘汰从尾部拿。
        private readonly LinkedList<Node> _order = new LinkedList<Node>();
        private readonly Dictionary<string, LinkedListNode<Node>> _index =
            new Dictionary<string, LinkedListNode<Node>>(StringComparer.Ordinal);
        // 在飞：id → 会话键（取消时按会话把它的在飞 id 全部标成取消）
        private readonly Dictionary<string, string> _inFlight =
            new Dictionary<string, string>(StringComparer.Ordinal);
        // 取消终态：id → 单调序号（只用于有界淘汰时找最老的）
        private readonly Dictionary<string, long> _cancelled =
            new Dictionary<string, long>(StringComparer.Ordinal);
        private long _cancelSeq;
        private long _jpegBytes;

        internal CommandLedger(int capacity, long jpegByteLimit)
        {
            if (capacity < 1) capacity = 1;
            _capacity = capacity;
            _jpegByteLimit = jpegByteLimit < 0 ? 0 : jpegByteLimit;
        }

        /** 缓存条目数（自测用） */
        internal int Count
        {
            get { lock (_gate) { return _index.Count; } }
        }

        /** 命中就返回原回执（并把它提到 MRU）；没有返回 false */
        internal bool TryGet(string id, out CachedReply reply)
        {
            reply = null;
            if (id == null) return false;
            lock (_gate)
            {
                LinkedListNode<Node> node;
                if (!_index.TryGetValue(id, out node)) return false;
                _order.Remove(node);
                _order.AddFirst(node);
                reply = node.Value.Reply;
                return true;
            }
        }

        /**
         * 记一条终态回执（同一个 id 重复写入时**保留先到的**：先完成的那次才是真实发生的动作）。
         * 容量满时从尾部淘汰最久未使用的条目。
         */
        internal void Put(string id, CachedReply reply)
        {
            if (id == null || reply == null) return;
            lock (_gate)
            {
                LinkedListNode<Node> existing;
                if (_index.TryGetValue(id, out existing))
                {
                    // 先到的终态优先；只把它提到 MRU（保序即可）
                    _order.Remove(existing);
                    _order.AddFirst(existing);
                    return;
                }
                Node node = new Node();
                node.Id = id;
                node.Reply = reply;
                LinkedListNode<Node> added = _order.AddFirst(node);
                _index[id] = added;
                _jpegBytes += reply.Jpeg == null ? 0 : reply.Jpeg.Length;
                while (_index.Count > _capacity || (_jpegByteLimit > 0 && _jpegBytes > _jpegByteLimit && _index.Count > 1))
                {
                    LinkedListNode<Node> last = _order.Last;
                    if (last == null) break;
                    _order.RemoveLast();
                    _index.Remove(last.Value.Id);
                    if (last.Value.Reply.Jpeg != null) _jpegBytes -= last.Value.Reply.Jpeg.Length;
                }
                Monitor.PulseAll(_gate);
            }
        }

        /** 登记一条在飞命令。返回 false = 同一个 id 已经有一条在飞（调用方应等待它的回执） */
        internal bool Begin(string id, string sessionKey)
        {
            if (id == null) return true;
            lock (_gate)
            {
                if (_inFlight.ContainsKey(id)) return false;
                _inFlight[id] = sessionKey == null ? "" : sessionKey;
                return true;
            }
        }

        /** 在飞结束（成功 / 失败 / 放弃都调）。没有缓存时等待者会得到「没有回执」 */
        internal void Finish(string id)
        {
            if (id == null) return;
            lock (_gate)
            {
                _inFlight.Remove(id);
                Monitor.PulseAll(_gate);
            }
        }

        internal bool IsInFlight(string id)
        {
            if (id == null) return false;
            lock (_gate) { return _inFlight.ContainsKey(id); }
        }

        /** 等同一个 id 的在飞命令结束并拿回执；超时 / 没有回执返回 false */
        internal bool WaitFor(string id, int timeoutMs, out CachedReply reply)
        {
            reply = null;
            if (id == null) return false;
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs < 0 ? 0 : timeoutMs);
            lock (_gate)
            {
                while (true)
                {
                    LinkedListNode<Node> node;
                    if (_index.TryGetValue(id, out node))
                    {
                        _order.Remove(node);
                        _order.AddFirst(node);
                        reply = node.Value.Reply;
                        return true;
                    }
                    if (!_inFlight.ContainsKey(id)) return false;
                    double remaining = (deadline - DateTime.UtcNow).TotalMilliseconds;
                    if (remaining <= 0) return false;
                    Monitor.Wait(_gate, (int)remaining);
                }
            }
        }

        /** 这个 id 是否被取消过（重试必须回取消终态，不得重新执行） */
        internal bool IsCancelled(string id)
        {
            if (id == null) return false;
            lock (_gate) { return _cancelled.ContainsKey(id); }
        }

        internal void MarkCancelled(string id)
        {
            if (id == null || id.Length == 0) return;
            lock (_gate)
            {
                if (!_cancelled.ContainsKey(id)) _cancelled[id] = ++_cancelSeq;
                if (_cancelled.Count > _capacity * 4 && _capacity > 0)
                {
                    // 有界：淘汰最老的一条取消记录（数量很小，线性找最小即可）
                    string oldest = null;
                    long oldestSeq = long.MaxValue;
                    foreach (KeyValuePair<string, long> pair in _cancelled)
                    {
                        if (pair.Value < oldestSeq)
                        {
                            oldestSeq = pair.Value;
                            oldest = pair.Key;
                        }
                    }
                    if (oldest != null) _cancelled.Remove(oldest);
                }
            }
        }

        /** 取消一个会话：把它所有在飞命令标成取消终态（排队 / 在跑的都不许再复活） */
        internal void CancelSession(string sessionKey)
        {
            if (sessionKey == null) return;
            List<string> ids = null;
            lock (_gate)
            {
                foreach (KeyValuePair<string, string> pair in _inFlight)
                {
                    if (!string.Equals(pair.Value, sessionKey, StringComparison.Ordinal)) continue;
                    if (ids == null) ids = new List<string>();
                    ids.Add(pair.Key);
                }
            }
            if (ids == null) return;
            for (int i = 0; i < ids.Count; i++) MarkCancelled(ids[i]);
        }

        /** 自测：清空（--selftest-command-id 用） */
        internal void Clear()
        {
            lock (_gate)
            {
                _order.Clear();
                _index.Clear();
                _inFlight.Clear();
                _cancelled.Clear();
                _jpegBytes = 0;
                Monitor.PulseAll(_gate);
            }
        }
    }
