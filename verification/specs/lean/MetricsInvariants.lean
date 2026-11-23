import Mathlib.Algebra.BigOperators.Field
import Mathlib.Algebra.Order.BigOperators.Group.Finset
import Mathlib.Data.Real.Basic
import Mathlib.Topology.MetricSpace.Pseudo.Defs

open scoped BigOperators

namespace Pivoi

section WeightedShift
variable {ι : Type*} [Fintype ι]

def pcls (raw weight : ι → ℝ) : ℝ := ∑ i, raw i * weight i
def rawCls (raw : ι → ℝ) : ℝ := ∑ i, raw i

theorem pcls_bounded_and_monotone (raw largerRaw weight largerWeight : ι → ℝ)
    (hr : ∀ i, 0 ≤ raw i) (hrr : ∀ i, raw i ≤ largerRaw i)
    (hw : ∀ i, 0 ≤ weight i) (hw₁ : ∀ i, weight i ≤ 1)
    (hww : ∀ i, weight i ≤ largerWeight i) :
    0 ≤ pcls raw weight ∧ pcls raw weight ≤ rawCls raw ∧
    pcls raw weight ≤ pcls largerRaw largerWeight := by
  refine ⟨?_, ?_, ?_⟩
  · exact Finset.sum_nonneg (fun i _ => mul_nonneg (hr i) (hw i))
  · apply Finset.sum_le_sum
    intro i _
    simpa using mul_le_mul_of_nonneg_left (hw₁ i) (hr i)
  · apply Finset.sum_le_sum
    intro i _
    exact mul_le_mul (hrr i) (hww i) (hw i) (le_trans (hr i) (hrr i))
end WeightedShift

section Churn
variable {P : Type*} [PseudoMetricSpace P]

def walkLength (start : P) (middle : List P) (finish : P) : ℝ :=
  match middle with
  | [] => dist start finish
  | next :: remaining => dist start next + walkLength next remaining finish

theorem walkLength_ge_distance (middle : List P) (start finish : P) :
    dist start finish ≤ walkLength start middle finish := by
  induction middle generalizing start with
  | nil => exact le_rfl
  | cons next remaining ih =>
    exact le_trans (dist_triangle start next finish)
      (add_le_add_left (ih next) (dist start next))

theorem churn_ge_one_triangle (start finish : P) (middle : List P)
    (hd : 0 < dist start finish) :
    1 ≤ walkLength start middle finish / dist start finish := by
  apply (le_div_iff₀ hd).2
  simpa using walkLength_ge_distance middle start finish
end Churn

section Fusion
variable {ι : Type*} [Fintype ι] [Nonempty ι]

def fused (s motion shift : ι → ℝ) (a b c : ℝ) (i : ι) : ℝ :=
  a * s i + b * motion i + c * shift i

def massTotal (mass : ι → ℝ) : ℝ := ∑ i, mass i

noncomputable def normalize (mass : ι → ℝ) (i : ι) : ℝ :=
  if massTotal mass = 0 then 1 / (Fintype.card ι : ℝ)
  else mass i / massTotal mass

omit [Nonempty ι] in
theorem normalize_nonnegative (mass : ι → ℝ) (hm : ∀ i, 0 ≤ mass i) :
    ∀ i, 0 ≤ normalize mass i := by
  have ht : 0 ≤ massTotal mass := Finset.sum_nonneg fun i _ => hm i
  intro i
  unfold normalize
  split
  · exact div_nonneg zero_le_one (Nat.cast_nonneg _)
  · exact div_nonneg (hm i) ht

theorem normalize_total (mass : ι → ℝ) : ∑ i, normalize mass i = 1 := by
  by_cases ht : massTotal mass = 0
  · have hn : (Fintype.card ι : ℝ) ≠ 0 := by
      exact_mod_cast (Nat.ne_of_gt (Fintype.card_pos : 0 < Fintype.card ι))
    simp only [normalize, if_pos ht, Finset.sum_const, Finset.card_univ, nsmul_eq_mul]
    rw [mul_one_div, div_self hn]
  · simp only [normalize, if_neg ht]
    rw [← Finset.sum_div]
    exact div_self ht

theorem saliency_fusion_preserves_simplex (s motion shift : ι → ℝ) (a b c : ℝ)
    (hs : ∀ i, 0 ≤ s i) (hm : ∀ i, 0 ≤ motion i) (hl : ∀ i, 0 ≤ shift i)
    (ha : 0 ≤ a) (hb : 0 ≤ b) (hc : 0 ≤ c) :
    (∀ i, 0 ≤ normalize (fused s motion shift a b c) i) ∧
    (∑ i, normalize (fused s motion shift a b c) i) = 1 := by
  have h : ∀ i, 0 ≤ fused s motion shift a b c i := by
    intro i
    exact add_nonneg (add_nonneg (mul_nonneg ha (hs i)) (mul_nonneg hb (hm i)))
      (mul_nonneg hc (hl i))
  exact ⟨normalize_nonnegative _ h, normalize_total _⟩
end Fusion

end Pivoi
